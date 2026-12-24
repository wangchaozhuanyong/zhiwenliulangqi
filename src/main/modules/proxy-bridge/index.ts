// 模块 4：本地 SOCKS5 / HTTP 带账密认证转发桥 + 断连硬熔断引擎（零外部依赖，纯 node:net + node:http）
// 特性：
// 1. 自有 BufferedSocketReader（零 socket.unshift，杜绝粘包/拆包握手死锁）
// 2. Resilient DNS（dns.resolve4 + dns.lookup + 公共 DNS 兜底）+ 多 IP 阶梯竞速直连（自动锁定低延迟网关 IP）
// 3. 标准 HTTP/1.x Content-Length & chunked 帧解析（收齐即刻返回，不被 CDN Keep-Alive 拖死）

import { createHash } from 'node:crypto'
import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import type { ProxyPoolProtocol } from '../../../shared/modules'
import type { ManagedSessionProxyRoute } from '../../browser/proxy'

export interface UpstreamProxyCredentials {
  id: string
  protocol: ProxyPoolProtocol
  host: string
  port: number
  username: string
  password: string
  enabled: boolean
  status: 'online' | 'offline' | 'unchecked'
}

export interface UpstreamProbeOutcome {
  ok: boolean
  latencyMs: number
  exitIp: string
  country: string
  region: string
  timezone: string
  error?: string
}

export interface UpstreamTunnelResult {
  socket: net.Socket
  trailing: Buffer
}

const TUNNEL_TIMEOUT_MS = 10_000
/** 浏览流量 CONNECT 隧道握手超时：住宅代理在 SPA 并发 30+ 资源加载时适当放宽，避免部分子资源 502 */
const CONNECT_TUNNEL_TIMEOUT_MS = 20_000
const PROBE_READ_TIMEOUT_MS = 8_000
const DNS_CACHE_TTL_MS = 5 * 60_000

const dnsCache = new Map<string, { ips: string[]; expiresAt: number }>()
const fastIpMemory = new Map<string, { ip: string; expiresAt: number }>()

const fallbackResolver = new dns.Resolver()
try {
  fallbackResolver.setServers(['223.5.5.5', '119.29.29.29', '1.1.1.1', '8.8.8.8'])
} catch {
  // ignore in restricted environments
}

/** 抗 macOS getaddrinfo 抖动的域名解析器（带 60 秒缓存） */
async function resolveHostIps(host: string): Promise<string[]> {
  const clean = host.trim().replace(/^\[|\]$/g, '')
  if (!clean) throw new Error('代理主机地址为空')
  if (net.isIP(clean) !== 0) return [clean]

  const now = Date.now()
  const cached = dnsCache.get(clean)
  if (cached && cached.expiresAt > now && cached.ips.length > 0) {
    return cached.ips
  }

  let ips: string[] = []
  try {
    const v4 = await dns.resolve4(clean)
    if (v4.length > 0) ips = v4
  } catch {
    // fallback to system lookup
  }

  if (ips.length === 0) {
    try {
      const records = await dns.lookup(clean, { all: true })
      const v4 = records.filter((r) => r.family === 4).map((r) => r.address)
      const v6 = records.filter((r) => r.family === 6).map((r) => r.address)
      ips = [...v4, ...v6]
    } catch {
      // fallback to public DNS
    }
  }

  if (ips.length === 0) {
    try {
      const pubV4 = await fallbackResolver.resolve4(clean)
      if (pubV4.length > 0) ips = pubV4
    } catch {
      // give up
    }
  }

  const deduped = [...new Set(ips)]
  if (deduped.length === 0) {
    throw new Error(`代理域名解析失败 (${clean})`)
  }
  dnsCache.set(clean, { ips: deduped, expiresAt: now + DNS_CACHE_TTL_MS })
  return deduped
}

/**
 * 多 IP 阶梯竞速 TCP 连接（Happy Eyeballs 思路）：
 * 对多 A 记录代理网关（如 ipdeep 8 个入口 IP），优先尝试最近最快的 IP，
 * 若 180ms 未连通则自动并行拉起下一个 IP，谁先连上用谁并销毁其余连接。
 */
async function connectTcpFast(
  host: string,
  port: number,
  timeoutMs = TUNNEL_TIMEOUT_MS
): Promise<net.Socket> {
  const ips = await resolveHostIps(host)
  const memKey = `${host}:${port}`
  const remembered = fastIpMemory.get(memKey)
  let candidates = [...ips]
  if (remembered && remembered.expiresAt > Date.now() && candidates.includes(remembered.ip)) {
    candidates = [remembered.ip, ...candidates.filter((ip) => ip !== remembered.ip)]
  }
  candidates = candidates.slice(0, 4)

  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false
    const sockets = new Set<net.Socket>()
    const staggerTimers: NodeJS.Timeout[] = []
    let failedCount = 0
    let lastError: Error | null = null

    const cleanupTimers = (): void => {
      clearTimeout(overallTimer)
      for (const t of staggerTimers) clearTimeout(t)
    }

    const overallTimer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanupTimers()
      for (const s of sockets) s.destroy()
      sockets.clear()
      reject(new Error(`连接代理端口超时 (${host}:${port})`))
    }, timeoutMs)

    const tryIp = (ip: string): void => {
      if (settled) return
      const s = net.connect({ host: ip, port })
      s.setNoDelay(true)
      sockets.add(s)

      s.once('connect', () => {
        if (settled) {
          s.destroy()
          return
        }
        settled = true
        cleanupTimers()
        sockets.delete(s)
        for (const other of sockets) other.destroy()
        sockets.clear()
        fastIpMemory.set(memKey, { ip, expiresAt: Date.now() + 15 * 60_000 })
        resolve(s)
      })

      s.once('error', (err) => {
        sockets.delete(s)
        s.destroy()
        if (settled) return
        lastError = err
        failedCount += 1
        if (failedCount >= candidates.length) {
          settled = true
          cleanupTimers()
          reject(lastError || new Error(`无法连接代理服务器 (${host}:${port})`))
        }
      })
    }

    candidates.forEach((ip, idx) => {
      if (idx === 0) {
        tryIp(ip)
      } else {
        staggerTimers.push(setTimeout(() => tryIp(ip), idx * 450))
      }
    })
  })
}

/**
 * 零 unshift 自有缓冲读取器：挂单次 data 监听将全部字节收进内部缓冲区，
 * 彻底杜绝粘包/拆包下 socket.unshift 导致的事件丢失与超时死锁。
 */
class BufferedSocketReader {
  private buf: Buffer = Buffer.alloc(0)
  private ended = false
  private error: Error | null = null
  private waiter: (() => void) | null = null
  private detached = false

  constructor(private readonly socket: net.Socket) {
    this.socket.on('data', this.onData)
    this.socket.on('error', this.onError)
    this.socket.on('close', this.onClose)
    this.socket.on('end', this.onClose)
  }

  private onData = (chunk: Buffer): void => {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    this.wake()
  }

  private onError = (err: Error): void => {
    this.error = err
    this.wake()
  }

  private onClose = (): void => {
    this.ended = true
    this.wake()
  }

  private wake(): void {
    if (this.waiter) {
      const fn = this.waiter
      this.waiter = null
      fn()
    }
  }

  private waitForMore(timeoutMs: number, label: string): Promise<void> {
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.reject(new Error(`${label}：代理服务器提前关闭连接`))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error(`${label}超时`))
      }, timeoutMs)
      this.waiter = () => {
        clearTimeout(timer)
        if (this.error) reject(this.error)
        else resolve()
      }
    })
  }

  async readExact(length: number, timeoutMs = TUNNEL_TIMEOUT_MS): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs
    while (this.buf.length < length) {
      const remain = deadline - Date.now()
      if (remain <= 0) throw new Error('读取代理握手响应超时')
      await this.waitForMore(remain, '读取代理握手响应')
      if (this.buf.length < length && this.ended) {
        throw new Error('代理服务器提前关闭连接')
      }
    }
    const out = this.buf.subarray(0, length)
    this.buf = this.buf.subarray(length)
    return out
  }

  async readUntil(marker: string, maxBytes = 16_384, timeoutMs = TUNNEL_TIMEOUT_MS): Promise<Buffer> {
    const markerBuf = Buffer.from(marker, 'utf8')
    const deadline = Date.now() + timeoutMs
    while (true) {
      const idx = this.buf.indexOf(markerBuf)
      if (idx !== -1) {
        const end = idx + markerBuf.length
        const out = this.buf.subarray(0, end)
        this.buf = this.buf.subarray(end)
        return out
      }
      if (this.buf.length > maxBytes) {
        throw new Error('HTTP 代理响应头异常过长')
      }
      const remain = deadline - Date.now()
      if (remain <= 0) throw new Error('HTTP 代理响应超时')
      await this.waitForMore(remain, 'HTTP 代理响应')
      if (this.ended && this.buf.indexOf(markerBuf) === -1) {
        throw new Error('HTTP 代理提前断开连接')
      }
    }
  }

  detach(): Buffer {
    if (!this.detached) {
      this.detached = true
      this.socket.removeListener('data', this.onData)
      this.socket.removeListener('error', this.onError)
      this.socket.removeListener('close', this.onClose)
      this.socket.removeListener('end', this.onClose)
    }
    const rest = this.buf
    this.buf = Buffer.alloc(0)
    return rest
  }
}

/** 将合法 IPv6 文本编码为 RFC 1928 ATYP=0x04 所需的 16 字节大端缓冲 */
function encodeIpv6Bytes(rawIp: string): Buffer | null {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]
  if (net.isIP(clean) !== 6) return null
  let normalized = clean
  // 处理末尾内嵌 IPv4（如 ::ffff:192.0.2.1）
  const lastColon = normalized.lastIndexOf(':')
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Parts = normalized
      .slice(lastColon + 1)
      .split('.')
      .map((n) => Number.parseInt(n, 10))
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null
    }
    const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16)
    const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16)
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`
  }

  const sides = normalized.split('::')
  if (sides.length > 2) return null
  const left = sides[0] ? sides[0].split(':').filter(Boolean) : []
  const right = sides.length === 2 && sides[1] ? sides[1].split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if ((sides.length === 1 && missing !== 0) || (sides.length === 2 && missing < 0)) return null
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  if (groups.length !== 8) return null

  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i], 16)
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null
    out.writeUInt16BE(val, i * 2)
  }
  return out
}

/** 构造 RFC 1928 SOCKS5 CONNECT 地址段：域名走 ATYP=0x03（远端解析防本地 DNS 泄漏），IP 字面量按 0x01/0x04 标准编码 */
function buildSocks5AddressBytes(targetHost: string): Buffer {
  const cleanHost = targetHost.trim().replace(/^\[|\]$/g, '')
  const ipKind = net.isIP(cleanHost)
  if (ipKind === 4) {
    const parts = cleanHost.split('.').map((n) => Number.parseInt(n, 10))
    return Buffer.from([0x01, parts[0], parts[1], parts[2], parts[3]])
  }
  if (ipKind === 6) {
    const v6 = encodeIpv6Bytes(cleanHost)
    if (v6) {
      return Buffer.concat([Buffer.from([0x04]), v6])
    }
  }
  const hostBuf = Buffer.from(cleanHost, 'utf8')
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
}

/** 通过上游 SOCKS5 代理（RFC 1928 + RFC 1929 账密认证 + 远端域名解析）建立 TCP 隧道 */
async function connectViaSocks5(
  proxy: UpstreamProxyCredentials,
  targetHost: string,
  targetPort: number,
  timeoutMs = TUNNEL_TIMEOUT_MS
): Promise<UpstreamTunnelResult> {
  const socket = await connectTcpFast(proxy.host, proxy.port, timeoutMs)
  const reader = new BufferedSocketReader(socket)

  try {
    const hasAuth = proxy.username.length > 0 || proxy.password.length > 0
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
    const greetingResp = await reader.readExact(2, timeoutMs)
    if (greetingResp[0] !== 0x05) {
      throw new Error('非标准 SOCKS5 代理协议（该端口可能是 HTTP 代理）')
    }
    const chosenMethod = greetingResp[1]
    if (chosenMethod === 0xff) {
      throw new Error('SOCKS5 代理拒绝认证方式')
    }

    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(proxy.username, 'utf8')
      const passBuf = Buffer.from(proxy.password, 'utf8')
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 用户名或密码超过 255 字节上限')
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf
      ])
      socket.write(authReq)
      const authResp = await reader.readExact(2, timeoutMs)
      if (authResp[1] !== 0x00) {
        throw new Error('SOCKS5 代理用户名或密码认证失败')
      }
    }

    // CONNECT：域名走 ATYP=0x03 由远端代理做 DNS 解析（防止本机 IPv4/IPv6 DNS 泄漏），IP 字面量按 0x01/0x04 标准编码
    const addrBuf = buildSocks5AddressBytes(targetHost)
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    const connectReq = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf])
    socket.write(connectReq)

    const head = await reader.readExact(4, timeoutMs)
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT 被拒绝（错误码 0x${head[1].toString(16)}）`)
    }
    const atyp = head[3]
    if (atyp === 0x01) {
      await reader.readExact(6, timeoutMs)
    } else if (atyp === 0x04) {
      await reader.readExact(18, timeoutMs)
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1, timeoutMs)
      await reader.readExact(lenBuf[0] + 2, timeoutMs)
    } else {
      throw new Error('SOCKS5 响应地址类型非法')
    }

    const trailing = reader.detach()
    return { socket, trailing }
  } catch (error) {
    reader.detach()
    socket.destroy()
    throw error
  }
}

/** 通过上游 HTTP/HTTPS 代理建立 CONNECT 隧道 */
async function connectViaHttpProxy(
  proxy: UpstreamProxyCredentials,
  targetHost: string,
  targetPort: number,
  timeoutMs = TUNNEL_TIMEOUT_MS
): Promise<UpstreamTunnelResult> {
  const rawTcp = await connectTcpFast(proxy.host, proxy.port, timeoutMs)
  const socket: net.Socket =
    proxy.protocol === 'https'
      ? await new Promise<tls.TLSSocket>((resolve, reject) => {
          const ts = tls.connect({ socket: rawTcp, servername: proxy.host })
          const timer = setTimeout(() => {
            ts.destroy()
            reject(new Error('HTTPS 代理 TLS 握手超时'))
          }, timeoutMs)
          ts.once('secureConnect', () => {
            clearTimeout(timer)
            resolve(ts)
          })
          ts.once('error', (err) => {
            clearTimeout(timer)
            reject(err)
          })
        })
      : rawTcp

  const reader = new BufferedSocketReader(socket)

  try {
    const hostPort = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`
    const headers = [
      `CONNECT ${hostPort} HTTP/1.1`,
      `Host: ${hostPort}`,
      'Proxy-Connection: Keep-Alive'
    ]
    if (proxy.username || proxy.password) {
      const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')
      headers.push(`Proxy-Authorization: Basic ${token}`)
    }
    socket.write(`${headers.join('\r\n')}\r\n\r\n`)
    const respHead = (await reader.readUntil('\r\n\r\n', 16_384, timeoutMs)).toString('utf8')
    const statusLine = respHead.split('\r\n')[0] || ''
    const match = /HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine)
    const code = match ? Number(match[1]) : 0
    if (code === 407) {
      throw new Error('HTTP 代理认证失败 (407 Proxy Authentication Required)')
    }
    if (code < 200 || code >= 300) {
      throw new Error(`HTTP 代理 CONNECT 失败：${statusLine || '无有效状态行'}`)
    }
    const trailing = reader.detach()
    return { socket, trailing }
  } catch (error) {
    reader.detach()
    socket.destroy()
    throw error
  }
}

export function openUpstreamTunnel(
  proxy: UpstreamProxyCredentials,
  targetHost: string,
  targetPort: number,
  timeoutMs = TUNNEL_TIMEOUT_MS
): Promise<UpstreamTunnelResult> {
  if (proxy.protocol === 'socks5') {
    return connectViaSocks5(proxy, targetHost, targetPort, timeoutMs)
  }
  return connectViaHttpProxy(proxy, targetHost, targetPort, timeoutMs)
}

/** 尝试解码 HTTP chunked 传输体，若已收到 0 长度终止块则返回完整文本 */
function tryDecodeChunked(buf: Buffer): string | null {
  let offset = 0
  const pieces: Buffer[] = []
  while (true) {
    const lineEnd = buf.indexOf('\r\n', offset)
    if (lineEnd === -1) return null
    const sizeHex = buf.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim()
    const chunkSize = Number.parseInt(sizeHex, 16)
    if (!Number.isFinite(chunkSize) || chunkSize < 0) return null
    offset = lineEnd + 2
    if (chunkSize === 0) {
      return Buffer.concat(pieces).toString('utf8')
    }
    if (offset + chunkSize + 2 > buf.length) return null
    pieces.push(buf.subarray(offset, offset + chunkSize))
    offset += chunkSize + 2
  }
}

/**
 * 经由上游真实隧道发起一次 HTTPS GET 请求：
 * 按 Content-Length 或 chunked 终止块判断收齐，收齐即刻主动断开并返回，
 * 彻底避免 CDN（如 Google Frontend / ipinfo.io）保持 Keep-Alive 不发 FIN 导致的假超时。
 */
async function httpGetViaTunnel(
  proxy: UpstreamProxyCredentials,
  host: string,
  port: number,
  path: string,
  useTls: boolean
): Promise<string> {
  const { socket: rawSocket } = await openUpstreamTunnel(proxy, host, port)
  const conn: net.Socket = useTls
    ? await new Promise<tls.TLSSocket>((resolve, reject) => {
        const ts = tls.connect({ socket: rawSocket, servername: host })
        const timer = setTimeout(() => {
          ts.destroy()
          reject(new Error('TLS 握手超时'))
        }, PROBE_READ_TIMEOUT_MS)
        ts.once('secureConnect', () => {
          clearTimeout(timer)
          resolve(ts)
        })
        ts.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })
    : rawSocket

  return new Promise<string>((resolve, reject) => {
    let rawBuf: Buffer = Buffer.alloc(0)
    let headerEndIdx = -1
    let contentLength: number | null = null
    let isChunked = false
    let settled = false

    const finish = (body: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      conn.destroy()
      resolve(body)
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      conn.destroy()
      reject(err)
    }

    const timer = setTimeout(() => {
      // 超时兜底：若其实已经收齐了合法 JSON 响应体，直接放行
      if (headerEndIdx !== -1) {
        const bodyStr = rawBuf.subarray(headerEndIdx + 4).toString('utf8')
        if (parseJsonBody(bodyStr)) {
          finish(bodyStr)
          return
        }
      }
      fail(new Error('探测出口 IP 超时'))
    }, PROBE_READ_TIMEOUT_MS)

    conn.on('data', (chunk: Buffer) => {
      if (settled) return
      rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk])

      if (headerEndIdx === -1) {
        headerEndIdx = rawBuf.indexOf('\r\n\r\n')
        if (headerEndIdx === -1) return
        const headText = rawBuf.subarray(0, headerEndIdx).toString('latin1')
        const clMatch = /\r\ncontent-length:\s*(\d+)/i.exec(`\r\n${headText}`)
        if (clMatch) contentLength = Number(clMatch[1])
        isChunked = /\r\ntransfer-encoding:[^\r\n]*chunked/i.test(`\r\n${headText}`)
      }

      const bodyBuf = rawBuf.subarray(headerEndIdx + 4)
      if (contentLength !== null && bodyBuf.length >= contentLength) {
        finish(bodyBuf.subarray(0, contentLength).toString('utf8'))
        return
      }
      if (isChunked) {
        const decoded = tryDecodeChunked(bodyBuf)
        if (decoded !== null) {
          finish(decoded)
          return
        }
      }
    })

    conn.once('error', (err) => fail(err))

    const onCloseOrEnd = (): void => {
      if (settled) return
      if (headerEndIdx !== -1) {
        const bodyBuf = rawBuf.subarray(headerEndIdx + 4)
        if (isChunked) {
          const decoded = tryDecodeChunked(bodyBuf)
          finish(decoded ?? bodyBuf.toString('utf8'))
        } else {
          finish(bodyBuf.toString('utf8'))
        }
      } else {
        finish(rawBuf.toString('utf8'))
      }
    }

    conn.once('end', onCloseOrEnd)
    conn.once('close', onCloseOrEnd)

    conn.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: CloudDock-Probe/1.0\r\nAccept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`
    )
  })
}

function parseJsonBody(body: string): Record<string, unknown> | null {
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 判断是否为确定性的代理认证或协议错误（无需浪费时间切换下一个探针） */
function isTerminalProxyError(msg: string): boolean {
  return (
    msg.includes('认证失败') ||
    msg.includes('拒绝认证') ||
    msg.includes('非标准 SOCKS5') ||
    msg.includes('407') ||
    msg.includes('域名解析失败')
  )
}

/** 真实测活上游代理（全 HTTPS 三级兜底：ipinfo.io -> ipwho.is -> api.ipify.org） */
export async function probeUpstreamProxy(
  proxy: UpstreamProxyCredentials
): Promise<UpstreamProbeOutcome> {
  const started = Date.now()
  let lastError = '测活失败'

  // 1) ipinfo.io（最稳，自带国家/城市/时区）
  try {
    const body = await httpGetViaTunnel(proxy, 'ipinfo.io', 443, '/json', true)
    const parsed = parseJsonBody(body)
    if (parsed && typeof parsed.ip === 'string' && parsed.ip) {
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - started),
        exitIp: parsed.ip,
        country: typeof parsed.country === 'string' ? parsed.country.trim().toUpperCase() : '',
        region:
          (typeof parsed.city === 'string' && parsed.city) ||
          (typeof parsed.region === 'string' && parsed.region) ||
          '',
        timezone: typeof parsed.timezone === 'string' ? parsed.timezone.trim() : ''
      }
    }
    lastError = 'ipinfo.io 响应非预期 JSON'
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    if (isTerminalProxyError(lastError)) {
      return {
        ok: false,
        latencyMs: 0,
        exitIp: '',
        country: '',
        region: '',
        timezone: '',
        error: lastError
      }
    }
  }

  // 2) ipwho.is（ipinfo 限流时的完整 GeoIP 兜底）
  try {
    const t2 = Date.now()
    const body = await httpGetViaTunnel(proxy, 'ipwho.is', 443, '/', true)
    const parsed = parseJsonBody(body)
    if (parsed && typeof parsed.ip === 'string' && parsed.ip) {
      const tzObj = parsed.timezone as Record<string, unknown> | undefined
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - t2),
        exitIp: parsed.ip,
        country:
          typeof parsed.country_code === 'string' ? parsed.country_code.trim().toUpperCase() : '',
        region:
          (typeof parsed.city === 'string' && parsed.city) ||
          (typeof parsed.region === 'string' && parsed.region) ||
          '',
        timezone: tzObj && typeof tzObj.id === 'string' ? tzObj.id.trim() : ''
      }
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    if (isTerminalProxyError(lastError)) {
      return {
        ok: false,
        latencyMs: 0,
        exitIp: '',
        country: '',
        region: '',
        timezone: '',
        error: lastError
      }
    }
  }

  // 3) api.ipify.org（无限流极简出口 IP 兜底）
  try {
    const t3 = Date.now()
    const body = await httpGetViaTunnel(proxy, 'api.ipify.org', 443, '/?format=json', true)
    const parsed = parseJsonBody(body)
    if (parsed && typeof parsed.ip === 'string' && parsed.ip) {
      // api.ipify.org 仅提供出口 IP 不含地理位置，国家与时区留空以保留该代理原有国家/时区，绝不误覆盖成 US
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - t3),
        exitIp: parsed.ip,
        country: '',
        region: '',
        timezone: ''
      }
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
  }

  return {
    ok: false,
    latencyMs: 0,
    exitIp: '',
    country: '',
    region: '',
    timezone: '',
    error: lastError
  }
}

export interface ProxyBridgeService {
  applyForSession(sessionId: string): Promise<boolean>
  refreshSessions(sessionIds: string[]): Promise<Set<string>>
  resolveManagedProxy(sessionId: string): Promise<ManagedSessionProxyRoute | null>
  ensureLocalPort(sessionId: string): Promise<number>
  disposeSession(sessionId: string): void
  disposeAll(): void
}

export function createProxyBridgeService(deps: {
  resolveUpstream: (sessionId: string) => {
    proxy: UpstreamProxyCredentials | null
    killSwitchEnabled: boolean
  }
  refreshManagedProxy: (sessionId: string) => Promise<void>
  onSessionApplied?: (sessionId: string) => void
  onSessionReadyToConnect?: (sessionId: string) => void
}): ProxyBridgeService {
  const servers = new Map<string, Promise<{ server: http.Server; port: number }>>()
  const sessionSockets = new Map<string, Set<net.Socket>>()

  function trackSocket(sessionId: string, sock: net.Socket): void {
    let set = sessionSockets.get(sessionId)
    if (!set) {
      set = new Set()
      sessionSockets.set(sessionId, set)
    }
    set.add(sock)
    const cleanup = (): void => {
      set?.delete(sock)
      if (set && set.size === 0 && sessionSockets.get(sessionId) === set) {
        sessionSockets.delete(sessionId)
      }
    }
    sock.once('close', cleanup)
  }

  function flushSessionSockets(sessionId: string): void {
    const set = sessionSockets.get(sessionId)
    if (!set || set.size === 0) return
    for (const sock of [...set]) {
      if (!sock.destroyed) sock.destroy()
    }
    set.clear()
    sessionSockets.delete(sessionId)
  }

  function createSessionServer(sessionId: string): Promise<{ server: http.Server; port: number }> {
    const server = http.createServer((req, res) => {
      const { proxy, killSwitchEnabled } = deps.resolveUpstream(sessionId)
      const directAllowed = !proxy && !killSwitchEnabled
      if (!directAllowed && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(
          killSwitchEnabled
            ? 'CloudDock Kill-Switch: Proxy is unbound or offline. Direct connection blocked.'
            : 'Proxy unavailable.'
        )
        return
      }

      let targetUrl: URL
      try {
        targetUrl = new URL(req.url || '')
      } catch {
        res.writeHead(400)
        res.end('Bad proxy request URL')
        return
      }
      const targetHost = targetUrl.hostname
      const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80)

      // 当窗口已切换为「本地直连（免熔断）」且旧外置 Chrome 仍挂在本地转发桥端口时，透明直连转发而非返回 502 断网
      if (directAllowed) {
        const headers: http.OutgoingHttpHeaders = {}
        for (const [k, v] of Object.entries(req.headers)) {
          if (!v || k.toLowerCase().startsWith('proxy-')) continue
          headers[k] = v
        }
        const upReq = http.request(
          {
            host: targetHost,
            port: targetPort,
            method: req.method,
            path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
            headers
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 502, upRes.headers)
            upRes.pipe(res)
          }
        )
        upReq.on('socket', (sock) => trackSocket(sessionId, sock))
        upReq.on('error', () => {
          if (!res.headersSent) res.writeHead(502)
          res.end('Direct HTTP forward error')
        })
        req.on('aborted', () => upReq.destroy())
        res.on('close', () => {
          if (!res.writableEnded) upReq.destroy()
        })
        req.pipe(upReq)
        return
      }

      if (proxy!.protocol === 'http') {
        void resolveHostIps(proxy!.host)
          .then((ips) => {
            const memKey = `${proxy!.host}:${proxy!.port}`
            const remembered = fastIpMemory.get(memKey)
            const chosenHost =
              remembered && remembered.expiresAt > Date.now() && ips.includes(remembered.ip)
                ? remembered.ip
                : ips[0] || proxy!.host
            const headers: http.OutgoingHttpHeaders = { ...req.headers }
            if (proxy!.username || proxy!.password) {
              headers['proxy-authorization'] = `Basic ${Buffer.from(`${proxy!.username}:${proxy!.password}`).toString('base64')}`
            }
            const upReq = http.request(
              {
                host: chosenHost,
                port: proxy!.port,
                method: req.method,
                path: req.url,
                headers
              },
              (upRes) => {
                res.writeHead(upRes.statusCode || 502, upRes.headers)
                upRes.pipe(res)
              }
            )
            upReq.on('socket', (sock) => trackSocket(sessionId, sock))
            upReq.on('error', () => {
              if (!res.headersSent) res.writeHead(502)
              res.end('Upstream HTTP proxy error')
            })
            req.on('aborted', () => upReq.destroy())
            res.on('close', () => {
              if (!res.writableEnded) upReq.destroy()
            })
            req.pipe(upReq)
          })
          .catch(() => {
            if (!res.headersSent) res.writeHead(502)
            res.end('Upstream HTTP proxy DNS error')
          })
        return
      }

      void openUpstreamTunnel(proxy!, targetHost, targetPort, CONNECT_TUNNEL_TIMEOUT_MS)
        .then(({ socket: tunnelSocket, trailing }) => {
          trackSocket(sessionId, tunnelSocket)
          if (!res.socket || res.socket.destroyed) {
            tunnelSocket.destroy()
            return
          }
          const pathWithQuery = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`
          const headerLines = [`${req.method || 'GET'} ${pathWithQuery} HTTP/1.1`]
          for (const [k, v] of Object.entries(req.headers)) {
            const lower = k.toLowerCase()
            if (!v || lower.startsWith('proxy-') || lower === 'connection') continue
            headerLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
          }
          if (!req.headers.host) headerLines.push(`Host: ${targetUrl.host}`)
          headerLines.push('Connection: close')
          tunnelSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`)
          if (trailing.length > 0 && res.socket) res.socket.write(trailing)
          req.pipe(tunnelSocket)
          tunnelSocket.pipe(res.socket)
          tunnelSocket.on('error', () => res.socket?.destroy())
          res.socket.on('error', () => tunnelSocket.destroy())
          req.on('aborted', () => tunnelSocket.destroy())
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502)
          res.end('Upstream SOCKS5 tunnel error')
        })
    })

    server.on('connect', (req, clientSocket, head) => {
      if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') {
        clientSocket.setNoDelay(true)
      }
      const { proxy, killSwitchEnabled } = deps.resolveUpstream(sessionId)
      const directAllowed = !proxy && !killSwitchEnabled
      if (!directAllowed && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
        clientSocket.write(
          killSwitchEnabled
            ? 'HTTP/1.1 502 CloudDock Kill-Switch Blocked\r\nConnection: close\r\n\r\n'
            : 'HTTP/1.1 502 Proxy Unavailable\r\nConnection: close\r\n\r\n'
        )
        clientSocket.destroy()
        return
      }

      const rawTarget = req.url || ''
      const lastColon = rawTarget.lastIndexOf(':')
      const targetHost = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).replace(
        /^\[|\]$/g,
        ''
      )
      const targetPort = lastColon > 0 ? Number(rawTarget.slice(lastColon + 1)) || 443 : 443

      const openTarget = directAllowed
        ? connectTcpFast(targetHost, targetPort, CONNECT_TUNNEL_TIMEOUT_MS).then((socket) => ({
            socket,
            trailing: Buffer.alloc(0)
          }))
        : openUpstreamTunnel(proxy!, targetHost, targetPort, CONNECT_TUNNEL_TIMEOUT_MS)

      void openTarget
        .then(({ socket: upstreamSocket, trailing }) => {
          trackSocket(sessionId, upstreamSocket)
          if (clientSocket.destroyed) {
            upstreamSocket.destroy()
            return
          }
          upstreamSocket.setNoDelay(true)
          upstreamSocket.setKeepAlive(true, 30_000)
          upstreamSocket.setTimeout(180_000, () => {
            if (!upstreamSocket.destroyed) upstreamSocket.destroy()
            if (!clientSocket.destroyed) clientSocket.destroy()
          })
          if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') {
            clientSocket.setNoDelay(true)
          }
          if ('setKeepAlive' in clientSocket && typeof clientSocket.setKeepAlive === 'function') {
            clientSocket.setKeepAlive(true, 30_000)
          }
          if ('setTimeout' in clientSocket && typeof clientSocket.setTimeout === 'function') {
            clientSocket.setTimeout(180_000, () => {
              if (!clientSocket.destroyed) clientSocket.destroy()
              if (!upstreamSocket.destroyed) upstreamSocket.destroy()
            })
          }
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (trailing.length > 0) clientSocket.write(trailing)
          if (head && head.length > 0) upstreamSocket.write(head)
          upstreamSocket.pipe(clientSocket)
          clientSocket.pipe(upstreamSocket)

          // 仅在出错时 destroy 对端；正常 FIN 交由 pipe() 优雅半关闭排干剩余字节，避免截断尾包导致页面局部加载失败
          upstreamSocket.on('error', () => {
            if (!clientSocket.destroyed) clientSocket.destroy()
          })
          clientSocket.on('error', () => {
            if (!upstreamSocket.destroyed) upstreamSocket.destroy()
          })
          upstreamSocket.on('close', (hadError) => {
            if (hadError && !clientSocket.destroyed) clientSocket.destroy()
          })
          clientSocket.on('close', (hadError) => {
            if (hadError && !upstreamSocket.destroyed) upstreamSocket.destroy()
          })
        })
        .catch(() => {
          if (!clientSocket.destroyed) {
            clientSocket.write(
              'HTTP/1.1 502 Upstream Proxy Handshake Failed\r\nConnection: close\r\n\r\n'
            )
            clientSocket.destroy()
          }
        })
    })

    server.on('connection', (sock) => {
      trackSocket(sessionId, sock)
    })

    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('无法获取本地代理转发桥端口'))
          return
        }
        resolve({ server, port: addr.port })
      })
    })
  }

  async function ensureLocalPort(sessionId: string): Promise<number> {
    let pending = servers.get(sessionId)
    if (!pending) {
      pending = createSessionServer(sessionId)
      servers.set(sessionId, pending)
    }
    try {
      return (await pending).port
    } catch (error) {
      if (servers.get(sessionId) === pending) servers.delete(sessionId)
      throw error
    }
  }

  async function resolveManagedProxy(sessionId: string): Promise<ManagedSessionProxyRoute | null> {
    const { proxy, killSwitchEnabled } = deps.resolveUpstream(sessionId)
    if (!proxy && !killSwitchEnabled) return null
    const port = await ensureLocalPort(sessionId)
    const passwordDigest = proxy?.password
      ? createHash('sha256').update(proxy.password).digest('hex').slice(0, 12)
      : ''
    const upstream = proxy
      ? [
          proxy.id,
          proxy.protocol,
          proxy.host,
          proxy.port,
          proxy.enabled,
          proxy.status,
          proxy.username,
          passwordDigest
        ]
      : null
    return { port, key: JSON.stringify(['bridge', port, killSwitchEnabled, upstream]) }
  }

  async function applyForSession(sessionId: string): Promise<boolean> {
    // 统一由托管引擎收口全部路由态（绑定代理 / 硬熔断阻断 / 本地直连走 system 继承电脑网络），
    // 彻底消除“刚切换走 system、重启或休眠唤醒后退回 direct”的行为分裂。
    deps.onSessionApplied?.(sessionId)
    await deps.refreshManagedProxy(sessionId)
    return true
  }

  async function refreshSessions(sessionIds: string[]): Promise<Set<string>> {
    const applied = new Set<string>()
    for (const id of sessionIds) {
      try {
        flushSessionSockets(id)
        deps.onSessionApplied?.(id)
        await deps.refreshManagedProxy(id)
        applied.add(id)
        const { proxy, killSwitchEnabled } = deps.resolveUpstream(id)
        if ((proxy && proxy.enabled && proxy.status !== 'offline') || !killSwitchEnabled) {
          deps.onSessionReadyToConnect?.(id)
        }
      } catch {
        console.warn(`[clouddock:proxy-bridge] 刷新会话 ${id} 代理路由失败`)
      }
    }
    return applied
  }

  function disposeSession(sessionId: string): void {
    flushSessionSockets(sessionId)
    const pending = servers.get(sessionId)
    if (!pending) return
    servers.delete(sessionId)
    void pending.then(({ server }) => server.close()).catch(() => undefined)
  }

  function disposeAll(): void {
    for (const id of [...servers.keys()]) {
      disposeSession(id)
    }
  }

  return {
    applyForSession,
    refreshSessions,
    resolveManagedProxy,
    ensureLocalPort,
    disposeSession,
    disposeAll
  }
}
