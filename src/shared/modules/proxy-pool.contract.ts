// Phase 2 智能代理池与本地转发桥共享契约（纯类型与 IPC 通道常量）
import type { ProxyHealthStatus, ProxyKind, ProxyPoolProtocol, ProxyRecord } from './clouddock.contract'

/** 渲染层展示用的聚合代理条目（实时包含已绑窗口列表与占用计数） */
export interface ProxyPoolItem extends ProxyRecord {
  boundSessionIds: string[]
  boundCount: number
}

export interface BatchImportProxiesPayload {
  rawText: string
  type: ProxyKind
  defaultProtocol: ProxyPoolProtocol
  maxBindings: number
  country?: string
  autoTest?: boolean
}

export interface BatchImportProxiesResult {
  importedCount: number
  skippedLines: number
  duplicateCount?: number
  fetchedFromApiCount?: number
  apiErrors?: string[]
  importedIds: string[]
}

export interface UpdateProxyPayload {
  id: string
  name?: string
  type?: ProxyKind
  protocol?: ProxyPoolProtocol
  host?: string
  port?: number
  username?: string
  password?: string
  country?: string
  region?: string
  maxBindings?: number
  refreshApiUrl?: string
  enabled?: boolean
  manualOnly?: boolean
}

export interface BindProxyPayload {
  sessionId: string
  proxyId: string | null
  forceOverbind?: boolean
}

export interface BindProxyResult {
  ok: boolean
  sessionId: string
  proxyId: string | null
  overbound?: boolean
  error?: string
}

export interface AutoMatchProxiesPayload {
  /** 缺省 = 对所有未绑定或所绑代理离线的账号自动补配 */
  sessionIds?: string[]
  onlyUnboundOrOffline?: boolean
}

export interface AutoMatchProxiesResult {
  assignedCount: number
  skippedCount: number
  skippedManualOnlyCount?: number
  skippedDirectBypassCount?: number
  insufficientCount: number
  assignments: Array<{ sessionId: string; proxyId: string; proxyName: string }>
}

export interface ProxyProbeResult {
  proxyId: string
  status: ProxyHealthStatus
  latencyMs: number
  exitIp: string
  country: string
  region: string
  timezone: string
  error?: string
}

export type RotateSessionIpMode =
  | 'session_rotated'
  | 'api_extracted'
  | 'pool_switched'
  | 'dynamic_reprobed'

export interface RotateSessionIpResult {
  ok: boolean
  sessionId: string
  mode?: RotateSessionIpMode
  proxyId?: string
  proxyName?: string
  oldExitIp?: string
  newExitIp?: string
  country?: string
  latencyMs?: number
  clonedForIsolation?: boolean
  error?: string
}

export interface ProxyBridgeSessionStatus {
  sessionId: string
  mode: 'bridged' | 'blocked_unbound' | 'blocked_offline' | 'direct'
  proxyId: string | null
  localPort: number | null
  reason?: string
}

export interface ProxyPoolSlotStats {
  totalProxies: number
  onlineCount: number
  uncheckedCount: number
  offlineCount: number
  disabledCount: number
  /** 全池全部代理的槽位总容量（始终与代理列表所有行 maxBindings 总和一致，绝不因离线悄悄缩水） */
  allTotalSlots: number
  /** 全部代理当前实际已绑定的窗口总数 */
  usedSlots: number
  /** 口径 A 核心指标：仅统计已启用且「实测在线」代理的真实剩余空位（逐条求 max(0, 上限-已绑)，绝不因单条超绑倒扣其他 IP 空位） */
  onlineFreeSlots: number
  /** 已启用且「实测在线」代理的总容量 */
  onlineTotalSlots: number
  /** 已启用且「待测活」代理的潜在剩余空位（点一键测活通过后即转为在线空位） */
  uncheckedFreeSlots: number
  staticCount: number
  ispCount: number
  dynamicCount: number
  mobileCount: number
}

/** 顶栏 TopHeader 与代理池页 ProxyPoolView 共用的唯一权威空位统计函数（确保口径 A 100% 严丝合缝） */
export function computeProxyPoolStats(proxies: ProxyPoolItem[]): ProxyPoolSlotStats {
  let onlineCount = 0
  let uncheckedCount = 0
  let offlineCount = 0
  let disabledCount = 0
  let allTotalSlots = 0
  let usedSlots = 0
  let onlineFreeSlots = 0
  let onlineTotalSlots = 0
  let uncheckedFreeSlots = 0
  let staticCount = 0
  let ispCount = 0
  let dynamicCount = 0
  let mobileCount = 0

  for (const p of proxies) {
    const maxB = Math.max(0, p.maxBindings || 0)
    const bound = Math.max(0, p.boundCount || 0)
    const rowFree = Math.max(0, maxB - bound)

    allTotalSlots += maxB
    usedSlots += bound

    if (p.type === 'static_residential') staticCount += 1
    else if (p.type === 'isp_residential') ispCount += 1
    else if (p.type === 'mobile') mobileCount += 1
    else dynamicCount += 1

    if (!p.enabled) {
      disabledCount += 1
      continue
    }

    if (p.status === 'online') {
      onlineCount += 1
      onlineTotalSlots += maxB
      onlineFreeSlots += rowFree
    } else if (p.status === 'offline') {
      offlineCount += 1
    } else {
      uncheckedCount += 1
      uncheckedFreeSlots += rowFree
    }
  }

  return {
    totalProxies: proxies.length,
    onlineCount,
    uncheckedCount,
    offlineCount,
    disabledCount,
    allTotalSlots,
    usedSlots,
    onlineFreeSlots,
    onlineTotalSlots,
    uncheckedFreeSlots,
    staticCount,
    ispCount,
    dynamicCount,
    mobileCount
  }
}

export const PROXY_POOL_CHANNELS = {
  list: 'clouddock:proxy-pool:list',
  batchImport: 'clouddock:proxy-pool:batch-import',
  update: 'clouddock:proxy-pool:update',
  delete: 'clouddock:proxy-pool:delete',
  batchDelete: 'clouddock:proxy-pool:batch-delete',
  bindSession: 'clouddock:proxy-pool:bind-session',
  autoMatch: 'clouddock:proxy-pool:auto-match',
  testOne: 'clouddock:proxy-pool:test-one',
  testAll: 'clouddock:proxy-pool:test-all',
  rotateSessionIp: 'clouddock:proxy-pool:rotate-session-ip',
  simulateStatus: 'clouddock:proxy-pool:simulate-status',
  changed: 'clouddock:proxy-pool:changed'
} as const
