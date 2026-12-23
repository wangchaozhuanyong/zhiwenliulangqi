// Telegram Bot API 多模式网络传输层（零额外代理依赖）
// 支持 4 种网络通路：
// 1. system：优先走 Electron net.fetch（自动继承 macOS/Windows 系统 VPN / Clash 代理），在纯 Node 测试环境自动回退 globalThis.fetch
// 2. custom_api_root：直连/系统代理访问用户自建 Cloudflare Worker 反代地址
// 3. custom_proxy：支持 http/https/socks5(h) 及带用户名密码代理，复用 proxy-bridge 的 openUpstreamTunnel
// 4. pool_proxy：直接复用软件代理池里的在线节点（支持自动选在线节点或指定某条节点）

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import type { ProxyPoolProtocol, TelegramProxyMode } from '../../../shared/modules'
import { openUpstreamTunnel, type UpstreamProxyCredentials } from '../proxy-bridge'

const DEFAULT_TELEGRAM_API_ROOT = 'https://api.telegram.org'
const DEFAULT_REQUEST_TIMEOUT_MS = 18_000

export type TelegramFetchFn = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>

/** 解析用户输入的自定义代理地址（支持 http:// / https:// / socks5:// / socks5h:// 与 host:port:user:pass） */
export function parseCustomProxyUrl(raw: string): UpstreamProxyCredentials | null {
  const trimmed = (raw || '').trim()
  if (!trimmed) return null

  if (/^(socks5h?|https?):\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const protoLower = u.protocol.replace(':', '').toLowerCase()
      const protocol: ProxyPoolProtocol = protoLower.startsWith('socks5')
        ? 'socks5'
        : protoLower === 'https'
          ? 'https'
          : 'http'
      const port = Number(u.port || (protocol === 'https' ? 443 : protocol === 'http' ? 80 : 1080))
      if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null
      return {
        id: 'tg-custom-proxy',
        protocol,
        host: u.hostname,
        port,
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || ''),
        enabled: true,
        status: 'online'
      }
    } catch {
      return null
    }
  }

  // 兼容直接粘贴 host:port 或 host:port:user:pass
  const parts = trimmed.split(':')
  if (parts.length >= 2) {
    const port = Number(parts[1])
    if (parts[0] && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return {
        id: 'tg-custom-proxy',
        protocol: 'http',
        host: parts[0],
        port,
        username: parts[2] || '',
        password: parts.slice(3).join(':') || '',
        enabled: true,
        status: 'online'
      }
    }
  }
  return null
}

/** 校验并规范化 Telegram API Root（仅放行 http/https，防止 file:// 等非法协议） */
export function normalizeTelegramApiRoot(raw?: string): string {
  const clean = (raw || '').trim().replace(/\/+$/, '')
  if (!clean) return DEFAULT_TELEGRAM_API_ROOT
  const parsed = new URL(clean)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Telegram API 地址仅支持 http/https 协议（当前：${parsed.protocol}）`)
  }
  return clean
}

function getSystemFetch(): TelegramFetchFn {
  try {
    // Electron 主进程下优先用 net.fetch，可原生遵循系统代理 / Clash TUN / PAC
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { net?: { fetch?: TelegramFetchFn } } | undefined
    if (electron?.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net)
    }
  } catch {
    // 非 Electron 环境（例如自动化单元测试）回退 Node 全局 fetch
  }
  return globalThis.fetch.bind(globalThis)
}

async function bodyToBuffer(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8')
  }
  // ReadableStream / Blob / FormData 兜底经 Response 转 ArrayBuffer
  const arr = await new Response(body as BodyInit).arrayBuffer()
  return Buffer.from(arr)
}

function headersToRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v
    })
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = v
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k] = String(v)
    }
  }
  return out
}

/** 经由上游 SOCKS5/HTTP/HTTPS 代理隧道发起 fetch 请求（支持带账密认证与远端 DNS 解析） */
export function createProxiedTelegramFetch(
  upstream: UpstreamProxyCredentials,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): TelegramFetchFn {
  return async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(urlStr)
    const isHttps = parsed.protocol === 'https:'
    const targetPort = Number(parsed.port || (isHttps ? 443 : 80))
    const targetHost = parsed.hostname
    const method = (init?.method || (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')).toUpperCase()
    const bodyBuf = await bodyToBuffer(init?.body)
    const headers = headersToRecord(init?.headers)
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength)
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
      headers['Accept-Encoding'] = 'identity'
    }

    const { socket: tunnelSocket } = await openUpstreamTunnel(
      upstream,
      targetHost,
      targetPort,
      Math.min(timeoutMs, 14_000)
    )

    let transportSocket: Duplex = tunnelSocket
    if (isHttps) {
      transportSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const ts = tls.connect({
          socket: tunnelSocket,
          servername: targetHost
        })
        const timer = setTimeout(() => {
          ts.destroy()
          reject(new Error(`经代理连接 ${targetHost} TLS 握手超时`))
        }, Math.min(timeoutMs, 12_000))
        ts.once('secureConnect', () => {
          clearTimeout(timer)
          resolve(ts)
        })
        ts.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false
      const cleanupAndFail = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        init?.signal?.removeEventListener('abort', onAbort)
        transportSocket.destroy()
        reject(err)
      }

      const onAbort = (): void => {
        cleanupAndFail(new Error('Telegram 请求已取消'))
      }
      if (init?.signal?.aborted) {
        onAbort()
        return
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        cleanupAndFail(new Error(`Telegram 请求超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)

      const requestFn = isHttps ? https.request : http.request
      const req = requestFn(
        {
          host: targetHost,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers,
          createConnection: () => transportSocket as unknown as import('node:net').Socket
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.once('end', () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            init?.signal?.removeEventListener('abort', onAbort)
            const respBuf = Buffer.concat(chunks)
            const respHeaders = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item)
              } else if (v !== undefined) {
                respHeaders.set(k, v)
              }
            }
            const status = res.statusCode ?? 200
            resolve(
              new Response(respBuf, {
                status,
                statusText: res.statusMessage || '',
                headers: respHeaders
              })
            )
            transportSocket.destroy()
          })
          res.once('error', (err) => cleanupAndFail(err))
        }
      )

      req.once('error', (err) => cleanupAndFail(err))
      if (bodyBuf && bodyBuf.byteLength > 0) {
        req.write(bodyBuf)
      }
      req.end()
    })
  }
}

export function resolveTelegramTransport(params: {
  proxyMode: TelegramProxyMode
  customProxyUrl?: string
  poolProxy?: UpstreamProxyCredentials | null
  apiRoot?: string
}): { apiRoot: string; fetchFn: TelegramFetchFn; routeLabel: string } {
  if (params.proxyMode === 'custom_api_root') {
    const apiRoot = normalizeTelegramApiRoot(params.apiRoot)
    return {
      apiRoot,
      fetchFn: wrapTimeoutFetch(getSystemFetch()),
      routeLabel: `反代 ${apiRoot}`
    }
  }

  if (params.proxyMode === 'custom_proxy') {
    const parsed = parseCustomProxyUrl(params.customProxyUrl || '')
    if (!parsed) {
      throw new Error('自定义代理地址无效，请填写如 http://127.0.0.1:7890 或 socks5://user:pass@host:port')
    }
    return {
      apiRoot: DEFAULT_TELEGRAM_API_ROOT,
      fetchFn: createProxiedTelegramFetch(parsed),
      routeLabel: `${parsed.protocol}://${parsed.host}:${parsed.port}`
    }
  }

  if (params.proxyMode === 'pool_proxy') {
    if (!params.poolProxy) {
      throw new Error('代理池中没有可用的启用代理节点，请先在「代理池」测活或切换为系统/自定义代理')
    }
    return {
      apiRoot: DEFAULT_TELEGRAM_API_ROOT,
      fetchFn: createProxiedTelegramFetch(params.poolProxy),
      routeLabel: `代理池 ${params.poolProxy.host}:${params.poolProxy.port}`
    }
  }

  return {
    apiRoot: DEFAULT_TELEGRAM_API_ROOT,
    fetchFn: wrapTimeoutFetch(getSystemFetch()),
    routeLabel: '系统直连 / 系统代理'
  }
}

function wrapTimeoutFetch(baseFetch: TelegramFetchFn, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): TelegramFetchFn {
  return async (input, init) => {
    const controller = new AbortController()
    const onOuterAbort = (): void => controller.abort()
    if (init?.signal?.aborted) controller.abort()
    else init?.signal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await baseFetch(input, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
      init?.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
}
