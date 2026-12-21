// 模块 8 子引擎：仿 Chrome 原生体验的网页实时翻译引擎
// 核心能力：
// 1. 递归穿透 Shadow DOM（完整覆盖 GCP Console / Vertex AI / Google AI Studio 的 Lit/WebComponents 界面）
// 2. 同时翻译文本节点 + placeholder + title + 按钮 value（自动跳过金额/数字/代码/邮箱/输入框，不破坏账单采集与交互）
// 3. 持续 MutationObserver 增量监听：滚动加载、点开菜单、切换子页或流式输出新英文内容自动实时翻译
// 4. 仿 Chrome 右上角悬浮译文控制条：[ 原文 | 简体中文 ] 零延迟瞬切 + [ 始终翻译此网站 ] 持久化规则
// 5. 全局词典 LRU 缓存：跨百个账号复用常见 GCP/AI Studio 界面词条，毫秒级出译文

import { net, type WebContents } from 'electron'

const DELIM_RE = /\s*⟪CD(\d+)⟫\s*/g
const MAX_CACHE_ENTRIES = 8000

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

async function fetchTranslateBatch(
  wc: WebContents,
  texts: string[],
  targetLang = 'zh-CN'
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (texts.length === 0) return result

  const missing: string[] = []
  for (const t of texts) {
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
    if (current.length > 0 && (currentLen + pieceLen > 1800 || current.length >= 28)) {
      chunks.push(current)
      current = []
      currentLen = 0
    }
    current.push(t)
    currentLen += pieceLen
  }
  if (current.length > 0) chunks.push(current)

  const translateChunk = async (items: string[]): Promise<void> => {
    const payload = items.map((s, idx) => `⟪CD${idx}⟫ ${s}`).join('\n')
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(payload)}`

    let resp: Response | null = null
    try {
      if (!wc.isDestroyed()) {
        resp = await wc.session.fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' }
        })
      }
    } catch {
      resp = null
    }
    if (!resp || !resp.ok) {
      resp = await net.fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })
    }
    if (!resp.ok) throw new Error(`翻译服务返回 HTTP ${resp.status}`)

    const data = (await resp.json()) as unknown
    if (!Array.isArray(data) || !Array.isArray(data[0])) return
    const fullText = (data[0] as unknown[])
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')

    const matches = [...fullText.matchAll(DELIM_RE)]
    if (matches.length === 0) {
      if (items.length === 1 && fullText.trim()) {
        const val = fullText.trim()
        result.set(items[0], val)
        cacheSet(targetLang, items[0], val)
      }
      return
    }
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i]
      const idx = Number(m[1])
      const start = (m.index ?? 0) + m[0].length
      const end = i + 1 < matches.length ? (matches[i + 1].index ?? fullText.length) : fullText.length
      const translated = fullText.slice(start, end).trim()
      if (Number.isInteger(idx) && idx >= 0 && idx < items.length && translated) {
        result.set(items[idx], translated)
        cacheSet(targetLang, items[idx], translated)
      }
    }
  }

  const queue = [...chunks]
  const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (next) {
        await translateChunk(next).catch((err) => {
          console.warn('[clouddock:translate] 分片翻译失败:', err)
        })
      }
    }
  })
  await Promise.all(workers)
  return result
}

/** 注入页内运行时（幂等）：支持 Shadow DOM 深度扫描、MutationObserver 增量监听与仿 Chrome 右上角翻译控制条 */
async function ensurePageTranslatorRuntime(
  wc: WebContents,
  opts: { hostname: string; autoAlways: boolean }
): Promise<void> {
  if (wc.isDestroyed()) return
  const initJson = JSON.stringify(opts)
  await wc.executeJavaScript(`(() => {
    const cfg = ${initJson};
    if (!window.__cdTr) {
      const SKIP_TAGS = new Set(['SCRIPT','STYLE','NOSCRIPT','CODE','PRE','KBD','SAMP','TEXTAREA','SVG','MATH']);
      const PURE_NUM_RE = /^[\\s\\d$€£¥₹.,:+\\-−–—%()/@#*_~|•·]+$/;
      const EMAIL_OR_URL_RE = /^(https?:\\/\\/|mailto:|\\S+@\\S+\\.\\S+)$/i;
      const HAS_FOREIGN_RE = /[A-Za-z]{2,}|[\\u3040-\\u30ff\\uac00-\\ud7af]/;

      const state = {
        mode: 'original',
        dirty: false,
        cmdQueue: [],
        hostname: cfg.hostname,
        autoAlways: cfg.autoAlways,
        textNodes: new Map(),      // TextNode -> { orig, translated }
        attrTargets: new Map(),    // Element -> { placeholder?, title?, value? } ({ orig, translated })
        dict: Object.create(null), // trimmedOrig -> translated
        observedRoots: new WeakSet(),
        minimized: false,
        statusText: ''
      };

      const shouldTranslate = (raw) => {
        if (!raw) return false;
        const t = raw.trim();
        if (t.length < 2 || t.length > 700) return false;
        if (!HAS_FOREIGN_RE.test(t)) return false;
        if (PURE_NUM_RE.test(t) || EMAIL_OR_URL_RE.test(t)) return false;
        return true;
      };

      const isInsideSkipped = (el) => {
        let cur = el;
        while (cur) {
          if (cur.nodeType === 1) {
            if (SKIP_TAGS.has(cur.tagName)) return true;
            if (cur.getAttribute && (cur.getAttribute('data-cd-no-translate') === '1' || cur.getAttribute('contenteditable') === 'true' || cur.getAttribute('translate') === 'no')) {
              return true;
            }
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

      const renderWidget = () => {
        let box = document.getElementById('__cd_chrome_translate_bar');
        if (!box) {
          box = document.createElement('div');
          box.id = '__cd_chrome_translate_bar';
          box.setAttribute('data-cd-no-translate', '1');
          document.documentElement.appendChild(box);
        }
        if (state.minimized) {
          box.style.cssText = [
            'position:fixed', 'top:12px', 'right:16px', 'z-index:2147483647',
            'background:rgba(24,28,38,0.92)', 'color:#e6edf7',
            'border:1px solid rgba(99,149,255,0.45)', 'border-radius:999px',
            'padding:5px 10px', 'cursor:pointer', 'display:flex', 'align-items:center', 'gap:5px',
            'font:500 12px/1 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
            'box-shadow:0 6px 20px rgba(0,0,0,0.3)', 'backdrop-filter:blur(10px)'
          ].join(';');
          box.innerHTML = '';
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
          'padding:10px 12px', 'width:296px',
          'box-shadow:0 12px 32px rgba(0,0,0,0.36)',
          'backdrop-filter:blur(12px)', '-webkit-backdrop-filter:blur(12px)',
          'font:400 12.5px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
          'user-select:none'
        ].join(';');
        box.innerHTML = '';

        // 顶部标题栏
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;';
        const title = document.createElement('div');
        title.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:600;font-size:12.5px;';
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
        closeBtn.onclick = () => box.remove();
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
        statusLine.style.cssText = 'font-size:11px;color:#93c5fd;margin-top:6px;';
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
        setMode(mode, statusText) {
          state.mode = mode;
          if (statusText !== undefined) state.statusText = statusText;
          const cnt = mode === 'translated' ? applyTranslated() : applyOriginal();
          renderWidget();
          return cnt;
        },
        setStatus(text) {
          state.statusText = text;
          renderWidget();
        },
        setAlways(hostname, enabled) {
          state.hostname = hostname;
          state.autoAlways = enabled;
          if (document.getElementById('__cd_chrome_translate_bar')) {
            renderWidget();
          }
        },
        pollStatus() {
          const cmds = state.cmdQueue.splice(0, state.cmdQueue.length);
          return { dirty: state.dirty, mode: state.mode, cmds };
        },
        removeWidget() {
          const b = document.getElementById('__cd_chrome_translate_bar');
          if (b) b.remove();
        }
      };
    } else {
      window.__cdTr.state.hostname = cfg.hostname;
      window.__cdTr.state.autoAlways = cfg.autoAlways;
    }
  })();`)
}

async function runDeltaTranslate(wc: WebContents, targetLang = 'zh-CN'): Promise<number> {
  if (wc.isDestroyed()) return 0
  const missing = (await wc.executeJavaScript(
    'window.__cdTr ? window.__cdTr.scanMissing() : []'
  )) as string[]

  if (Array.isArray(missing) && missing.length > 0) {
    const dict = await fetchTranslateBatch(wc, missing, targetLang)
    const obj: Record<string, string> = {}
    for (const [k, v] of dict.entries()) obj[k] = v
    if (Object.keys(obj).length > 0 && !wc.isDestroyed()) {
      return (await wc.executeJavaScript(
        `window.__cdTr ? window.__cdTr.ingestDict(${JSON.stringify(obj)}) : 0`
      )) as number
    }
  }
  if (wc.isDestroyed()) return 0
  return (await wc.executeJavaScript(
    `window.__cdTr && window.__cdTr.state.mode === 'translated' ? window.__cdTr.setMode('translated') : 0`
  )) as number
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

/** 整页实时翻译成简体中文（穿透 Shadow DOM + 持续监听动态 DOM 变更 + 仿 Chrome 控制条） */
export async function translatePageToChinese(
  wc: WebContents,
  deps: PageTranslateHostDeps,
  opts: { targetLang?: string; silentAuto?: boolean } = {}
): Promise<void> {
  if (wc.isDestroyed()) return
  const targetLang = opts.targetLang ?? 'zh-CN'
  const hostname = extractHostname(wc.getURL())
  const autoAlways = hostname ? deps.isAutoTranslateHost(hostname) : false

  try {
    await ensurePageTranslatorRuntime(wc, { hostname, autoAlways })
    await wc.executeJavaScript(
      `window.__cdTr && window.__cdTr.setMode('translated', '正在扫描并实时翻译当前网页（含组件与输入框提示）...')`
    )

    const count = await runDeltaTranslate(wc, targetLang)
    if (wc.isDestroyed()) return
    await wc.executeJavaScript(
      `window.__cdTr && window.__cdTr.setStatus(${JSON.stringify(
        count > 0
          ? `✅ 已翻译 ${count} 处 · 滚动/点击新内容将自动翻译`
          : '✅ 实时翻译已就绪 · 出现外文将自动翻译'
      )})`
    )
    if (opts.silentAuto) {
      await wc
        .executeJavaScript(
          `if (window.__cdTr) { window.__cdTr.state.minimized = true; window.__cdTr.setStatus(window.__cdTr.state.statusText); }`
        )
        .catch(() => undefined)
    }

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
            const polled = (await wc.executeJavaScript(
              'window.__cdTr ? window.__cdTr.pollStatus() : null'
            )) as {
              dirty: boolean
              mode: 'translated' | 'original'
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
              } else if (cmd.type === 'set-always' && cmd.host) {
                await deps.setAutoTranslateHost(cmd.host, cmd.enabled)
              }
            }

            if (polled.mode === 'translated' && polled.dirty) {
              const total = await runDeltaTranslate(wc, watch.targetLang)
              if (!wc.isDestroyed() && total > 0) {
                await wc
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
  } catch (err) {
    if (!wc.isDestroyed()) {
      await wc
        .executeJavaScript(
          `window.__cdTr && window.__cdTr.setStatus(${JSON.stringify(
            `⚠ 翻译失败：${err instanceof Error ? err.message : String(err)}`
          )})`
        )
        .catch(() => undefined)
    }
  }
}

/** 还原当前页被翻译的文本（瞬切回原文，不刷新页面） */
export async function restorePageOriginalText(wc: WebContents): Promise<void> {
  if (wc.isDestroyed()) return
  const watch = activeWatches.get(wc)
  if (watch) watch.mode = 'original'
  await wc
    .executeJavaScript(
      `(() => {
        if (window.__cdTr) {
          window.__cdTr.setMode('original', '已还原网页原文');
        }
      })();`
    )
    .catch(() => undefined)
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
  await translatePageToChinese(wc, deps)
  return 'translated'
}

/** 翻译选中的文本并在页面悬浮卡片中显示译文（带一键复制） */
export async function translateSelectionToChinese(
  wc: WebContents,
  selectionText: string
): Promise<void> {
  const clean = selectionText.trim().slice(0, 1500)
  if (!clean || wc.isDestroyed()) return

  try {
    const dict = await fetchTranslateBatch(wc, [clean], 'zh-CN')
    const translated = dict.get(clean)
    if (!translated || wc.isDestroyed()) return
    const payload = JSON.stringify({ translated })
    await wc.executeJavaScript(`(() => {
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
        'user-select:text'
      ].join(';');

      const head = document.createElement('div');
      head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;';
      const title = document.createElement('strong');
      title.textContent = '🌐 选中文字译文（简体中文）';
      title.style.cssText = 'font-size:12px;color:#93c5fd;';
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;align-items:center;';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制译文';
      copyBtn.style.cssText = 'border:1px solid rgba(147,197,253,0.45);background:rgba(59,130,246,0.2);color:#93c5fd;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;';
      copyBtn.onclick = () => {
        navigator.clipboard?.writeText(data.translated).catch(() => {});
        copyBtn.textContent = '已复制 ✓';
      };
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'border:none;background:transparent;color:#9aa4b2;font-size:16px;cursor:pointer;line-height:1;';
      closeBtn.onclick = () => box.remove();
      actions.append(copyBtn, closeBtn);
      head.append(title, actions);

      const body = document.createElement('div');
      body.textContent = data.translated;
      body.style.cssText = 'white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;';

      box.append(head, body);
      document.documentElement.appendChild(box);
    })();`)
  } catch (err) {
    console.warn('[clouddock:translate] 划词翻译失败:', err)
  }
}
