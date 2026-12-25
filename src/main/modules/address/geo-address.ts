// 模块 8 子引擎：实时出口 IP 归属与邮编探针 + 基于开源地图（Zippopotam / Photon / Nominatim）的同邮编真实街道解析器
// 设计原则：
// 1. 零 Electron 依赖（所有网络请求由调用方注入 fetcher，确保代理通道严格隔离、零本机 IP 泄露，且便于独立单测验证）
// 2. 多源免费 HTTPS GeoIP 自动兜底（ipinfo.io → ipwho.is → ipapi.co），优先返回精确邮编、城市、州/省、经纬度
// 3. 按邮编查找同片区真实街道与门牌号：每次点击可在同邮编范围内随机轮换不同真实街道，限流或无数据自动平滑降级，绝不报错卡顿

import { randomInt } from 'node:crypto'
import {
  getCountryInfo,
  type AddressGenerationSource,
  type IpGeoLocationInfo
} from '../../../shared/modules'

export type GeoHttpFetcher = (url: string, init?: RequestInit) => Promise<Response>

export interface ResolvedPostalLocation {
  countryCode: string
  countryName: string
  city: string
  state: string
  stateCode: string
  postalCode: string
  street: string
  houseNumber?: string
  latitude?: number
  longitude?: number
  source: AddressGenerationSource
  sourceLabel: string
  note?: string
}

const HTTP_TIMEOUT_MS = 8500
const MAP_USER_AGENT = 'CloudDock-AddressHelper/2.0 (+https://github.com/wangchaozhuanyong/zhiwenliulangqi)'

/** 美国 50 州 + DC 完整映射（含各州主流电话区号），确保任意美国 IP 州都能生成准确缩写与本地化电话 */
export const US_STATE_TABLE: Record<string, { name: string; areaCodes: string[] }> = {
  AL: { name: 'Alabama', areaCodes: ['205', '251', '256', '334'] },
  AK: { name: 'Alaska', areaCodes: ['907'] },
  AZ: { name: 'Arizona', areaCodes: ['480', '520', '602', '623'] },
  AR: { name: 'Arkansas', areaCodes: ['479', '501', '870'] },
  CA: { name: 'California', areaCodes: ['213', '310', '323', '408', '415', '619', '650', '714'] },
  CO: { name: 'Colorado', areaCodes: ['303', '719', '720', '970'] },
  CT: { name: 'Connecticut', areaCodes: ['203', '475', '860'] },
  DE: { name: 'Delaware', areaCodes: ['302'] },
  DC: { name: 'District of Columbia', areaCodes: ['202'] },
  FL: { name: 'Florida', areaCodes: ['305', '407', '561', '786', '813', '904'] },
  GA: { name: 'Georgia', areaCodes: ['404', '470', '678', '770'] },
  HI: { name: 'Hawaii', areaCodes: ['808'] },
  ID: { name: 'Idaho', areaCodes: ['208', '986'] },
  IL: { name: 'Illinois', areaCodes: ['312', '630', '708', '773', '847'] },
  IN: { name: 'Indiana', areaCodes: ['219', '260', '317', '574'] },
  IA: { name: 'Iowa', areaCodes: ['319', '515', '563', '712'] },
  KS: { name: 'Kansas', areaCodes: ['316', '620', '785', '913'] },
  KY: { name: 'Kentucky', areaCodes: ['270', '502', '606', '859'] },
  LA: { name: 'Louisiana', areaCodes: ['225', '318', '337', '504'] },
  ME: { name: 'Maine', areaCodes: ['207'] },
  MD: { name: 'Maryland', areaCodes: ['240', '301', '410', '443'] },
  MA: { name: 'Massachusetts', areaCodes: ['508', '617', '781', '857'] },
  MI: { name: 'Michigan', areaCodes: ['248', '313', '517', '616', '734'] },
  MN: { name: 'Minnesota', areaCodes: ['612', '651', '763', '952'] },
  MS: { name: 'Mississippi', areaCodes: ['228', '601', '662'] },
  MO: { name: 'Missouri', areaCodes: ['314', '417', '573', '816'] },
  MT: { name: 'Montana', areaCodes: ['406'] },
  NE: { name: 'Nebraska', areaCodes: ['308', '402', '531'] },
  NV: { name: 'Nevada', areaCodes: ['702', '725', '775'] },
  NH: { name: 'New Hampshire', areaCodes: ['603'] },
  NJ: { name: 'New Jersey', areaCodes: ['201', '609', '732', '856', '908', '973'] },
  NM: { name: 'New Mexico', areaCodes: ['505', '575'] },
  NY: { name: 'New York', areaCodes: ['212', '315', '347', '516', '646', '718', '917'] },
  NC: { name: 'North Carolina', areaCodes: ['704', '828', '910', '919', '980'] },
  ND: { name: 'North Dakota', areaCodes: ['701'] },
  OH: { name: 'Ohio', areaCodes: ['216', '330', '419', '513', '614'] },
  OK: { name: 'Oklahoma', areaCodes: ['405', '580', '918'] },
  OR: { name: 'Oregon', areaCodes: ['503', '541', '971'] },
  PA: { name: 'Pennsylvania', areaCodes: ['215', '267', '412', '610', '717'] },
  RI: { name: 'Rhode Island', areaCodes: ['401'] },
  SC: { name: 'South Carolina', areaCodes: ['803', '843', '864'] },
  SD: { name: 'South Dakota', areaCodes: ['605'] },
  TN: { name: 'Tennessee', areaCodes: ['423', '615', '865', '901'] },
  TX: { name: 'Texas', areaCodes: ['210', '214', '281', '469', '512', '713', '817', '972'] },
  UT: { name: 'Utah', areaCodes: ['385', '435', '801'] },
  VT: { name: 'Vermont', areaCodes: ['802'] },
  VA: { name: 'Virginia', areaCodes: ['540', '571', '703', '757', '804'] },
  WA: { name: 'Washington', areaCodes: ['206', '253', '360', '425', '509'] },
  WV: { name: 'West Virginia', areaCodes: ['304', '681'] },
  WI: { name: 'Wisconsin', areaCodes: ['262', '414', '608', '920'] },
  WY: { name: 'Wyoming', areaCodes: ['307'] }
}

const US_STATE_NAME_TO_CODE = new Map<string, string>(
  Object.entries(US_STATE_TABLE).map(([code, entry]) => [entry.name.toLowerCase(), code])
)

/** 加拿大各省简称与主流区号 */
const CA_PROVINCE_TABLE: Record<string, { name: string; areaCodes: string[] }> = {
  ON: { name: 'Ontario', areaCodes: ['416', '647', '437', '613', '905'] },
  BC: { name: 'British Columbia', areaCodes: ['604', '778', '236'] },
  QC: { name: 'Quebec', areaCodes: ['514', '438', '418'] },
  AB: { name: 'Alberta', areaCodes: ['403', '587', '780'] },
  MB: { name: 'Manitoba', areaCodes: ['204', '431'] },
  SK: { name: 'Saskatchewan', areaCodes: ['306', '639'] },
  NS: { name: 'Nova Scotia', areaCodes: ['902', '782'] },
  NB: { name: 'New Brunswick', areaCodes: ['506'] },
  NL: { name: 'Newfoundland and Labrador', areaCodes: ['709'] },
  PE: { name: 'Prince Edward Island', areaCodes: ['902'] }
}

const CA_PROVINCE_NAME_TO_CODE = new Map<string, string>(
  Object.entries(CA_PROVINCE_TABLE).map(([code, entry]) => [entry.name.toLowerCase(), code])
)

/** 常见国家电话国际冠码（超出预设 13 国的地区用于自动拼装规范号码） */
export const COUNTRY_DIAL_CODES: Record<string, string> = {
  US: '+1',
  CA: '+1',
  GB: '+44',
  AU: '+61',
  NZ: '+64',
  JP: '+81',
  KR: '+82',
  SG: '+65',
  MY: '+60',
  HK: '+852',
  TW: '+886',
  TH: '+66',
  VN: '+84',
  ID: '+62',
  PH: '+63',
  IN: '+91',
  DE: '+49',
  FR: '+33',
  NL: '+31',
  IT: '+39',
  ES: '+34',
  PT: '+351',
  CH: '+41',
  AT: '+43',
  BE: '+32',
  SE: '+46',
  NO: '+47',
  DK: '+45',
  FI: '+358',
  IE: '+353',
  PL: '+48',
  CZ: '+420',
  BR: '+55',
  MX: '+52',
  AR: '+54',
  CL: '+56',
  CO: '+57',
  TR: '+90',
  AE: '+971',
  IL: '+972',
  ZA: '+27'
}

export function normalizeUsState(
  region: string,
  regionCode: string
): { state: string; stateCode: string; areaCodes: string[] } {
  const codeUp = regionCode.trim().toUpperCase().replace(/^US-/, '')
  if (codeUp && US_STATE_TABLE[codeUp]) {
    return {
      state: US_STATE_TABLE[codeUp].name,
      stateCode: codeUp,
      areaCodes: US_STATE_TABLE[codeUp].areaCodes
    }
  }
  const byName = US_STATE_NAME_TO_CODE.get(region.trim().toLowerCase())
  if (byName && US_STATE_TABLE[byName]) {
    return {
      state: US_STATE_TABLE[byName].name,
      stateCode: byName,
      areaCodes: US_STATE_TABLE[byName].areaCodes
    }
  }
  return {
    state: region.trim() || 'California',
    stateCode: codeUp || '',
    areaCodes: ['213', '310', '415']
  }
}

export function normalizeCaProvince(
  region: string,
  regionCode: string
): { state: string; stateCode: string; areaCodes: string[] } {
  const codeUp = regionCode.trim().toUpperCase().replace(/^CA-/, '')
  if (codeUp && CA_PROVINCE_TABLE[codeUp]) {
    return {
      state: CA_PROVINCE_TABLE[codeUp].name,
      stateCode: codeUp,
      areaCodes: CA_PROVINCE_TABLE[codeUp].areaCodes
    }
  }
  const byName = CA_PROVINCE_NAME_TO_CODE.get(region.trim().toLowerCase())
  if (byName && CA_PROVINCE_TABLE[byName]) {
    return {
      state: CA_PROVINCE_TABLE[byName].name,
      stateCode: byName,
      areaCodes: CA_PROVINCE_TABLE[byName].areaCodes
    }
  }
  return {
    state: region.trim() || 'Ontario',
    stateCode: codeUp || '',
    areaCodes: ['416', '647']
  }
}

function formatCountryDisplayName(code: string, fallbackEn?: string): string {
  const up = code.trim().toUpperCase()
  const info = getCountryInfo(up)
  if (info && info.en !== up) {
    return `${info.en} (${info.zh})`
  }
  if (fallbackEn && fallbackEn.trim()) {
    return info?.zh && info.zh !== up ? `${fallbackEn.trim()} (${info.zh})` : fallbackEn.trim()
  }
  return up || 'United States (美国)'
}

async function fetchJsonSafe(
  fetcher: GeoHttpFetcher,
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = HTTP_TIMEOUT_MS
): Promise<unknown> {
  const resp = await fetcher(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`)
  }
  return await resp.json()
}

function parseFiniteNum(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val.trim())
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function cleanStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : ''
}

/**
 * 探测当前出口 IP 的精准地理信息与邮编（严格通过注入的 fetcher 走账号代理或直连，绝不泄露本机 IP）。
 * 3 级 HTTPS 探针自动兜底：ipinfo.io → ipwho.is → ipapi.co
 */
export async function probeExitIpGeo(opts: {
  ipFetcher: GeoHttpFetcher
  mapFetcher: GeoHttpFetcher
  routeMode: 'proxy' | 'direct'
  sessionId?: string
}): Promise<IpGeoLocationInfo> {
  let partial: IpGeoLocationInfo | null = null
  const errors: string[] = []

  const tryAccept = (candidate: IpGeoLocationInfo): boolean => {
    if (!candidate.ip || !candidate.countryCode) return false
    if (!partial) {
      partial = candidate
    } else {
      // 补全缺失字段（特别是邮编和经纬度）
      if (!partial.postalCode && candidate.postalCode) partial.postalCode = candidate.postalCode
      if (!partial.city && candidate.city) partial.city = candidate.city
      if (!partial.region && candidate.region) partial.region = candidate.region
      if (!partial.regionCode && candidate.regionCode) partial.regionCode = candidate.regionCode
      if (partial.latitude === undefined && candidate.latitude !== undefined) {
        partial.latitude = candidate.latitude
      }
      if (partial.longitude === undefined && candidate.longitude !== undefined) {
        partial.longitude = candidate.longitude
      }
      if (!partial.timezone && candidate.timezone) partial.timezone = candidate.timezone
    }
    return Boolean(partial.postalCode) || partial.countryCode === 'HK'
  }

  // Tier 1: ipinfo.io/json（速度快、对美/欧/日/新等邮编覆盖率高）
  try {
    const raw = (await fetchJsonSafe(opts.ipFetcher, 'https://ipinfo.io/json', {
      'User-Agent': 'curl/8.7.1'
    })) as Record<string, unknown>
    const ip = cleanStr(raw.ip)
    const cc = cleanStr(raw.country).toUpperCase()
    const loc = cleanStr(raw.loc)
    let lat: number | undefined
    let lon: number | undefined
    if (loc.includes(',')) {
      const [la, lo] = loc.split(',')
      lat = parseFiniteNum(la)
      lon = parseFiniteNum(lo)
    }
    if (ip && cc) {
      const region = cleanStr(raw.region)
      const normUs = cc === 'US' ? normalizeUsState(region, '') : null
      const normCa = cc === 'CA' ? normalizeCaProvince(region, '') : null
      const ok = tryAccept({
        ip,
        countryCode: cc,
        countryName: formatCountryDisplayName(cc),
        region: normUs?.state || normCa?.state || region,
        regionCode: normUs?.stateCode || normCa?.stateCode || '',
        city: cleanStr(raw.city),
        postalCode: cleanStr(raw.postal),
        latitude: lat,
        longitude: lon,
        timezone: cleanStr(raw.timezone) || undefined,
        routeMode: opts.routeMode,
        sessionId: opts.sessionId,
        provider: 'ipinfo.io'
      })
      if (ok && partial) return finalizeGeo(partial, opts.mapFetcher)
    }
  } catch (err) {
    errors.push(`ipinfo.io: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Tier 2: ipwho.is（自带 postal + region_code + lat/lon）
  try {
    const raw = (await fetchJsonSafe(opts.ipFetcher, 'https://ipwho.is/', {
      'User-Agent': MAP_USER_AGENT
    })) as Record<string, unknown>
    if (raw.success !== false) {
      const ip = cleanStr(raw.ip)
      const cc = cleanStr(raw.country_code).toUpperCase()
      const tzObj = raw.timezone as Record<string, unknown> | undefined
      if (ip && cc) {
        const region = cleanStr(raw.region)
        const regionCode = cleanStr(raw.region_code).toUpperCase()
        const normUs = cc === 'US' ? normalizeUsState(region, regionCode) : null
        const normCa = cc === 'CA' ? normalizeCaProvince(region, regionCode) : null
        const ok = tryAccept({
          ip,
          countryCode: cc,
          countryName: formatCountryDisplayName(cc, cleanStr(raw.country)),
          region: normUs?.state || normCa?.state || region,
          regionCode: normUs?.stateCode || normCa?.stateCode || regionCode,
          city: cleanStr(raw.city),
          postalCode: cleanStr(raw.postal),
          latitude: parseFiniteNum(raw.latitude),
          longitude: parseFiniteNum(raw.longitude),
          timezone: cleanStr(tzObj?.id) || undefined,
          routeMode: opts.routeMode,
          sessionId: opts.sessionId,
          provider: 'ipwho.is'
        })
        if (ok && partial) return finalizeGeo(partial, opts.mapFetcher)
      }
    }
  } catch (err) {
    errors.push(`ipwho.is: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Tier 3: ipapi.co/json
  try {
    const raw = (await fetchJsonSafe(opts.ipFetcher, 'https://ipapi.co/json/', {
      'User-Agent': MAP_USER_AGENT
    })) as Record<string, unknown>
    if (!raw.error) {
      const ip = cleanStr(raw.ip)
      const cc = cleanStr(raw.country_code || raw.country).toUpperCase()
      if (ip && cc) {
        const region = cleanStr(raw.region)
        const regionCode = cleanStr(raw.region_code).toUpperCase()
        const normUs = cc === 'US' ? normalizeUsState(region, regionCode) : null
        const normCa = cc === 'CA' ? normalizeCaProvince(region, regionCode) : null
        tryAccept({
          ip,
          countryCode: cc,
          countryName: formatCountryDisplayName(cc, cleanStr(raw.country_name)),
          region: normUs?.state || normCa?.state || region,
          regionCode: normUs?.stateCode || normCa?.stateCode || regionCode,
          city: cleanStr(raw.city),
          postalCode: cleanStr(raw.postal),
          latitude: parseFiniteNum(raw.latitude),
          longitude: parseFiniteNum(raw.longitude),
          timezone: cleanStr(raw.timezone) || undefined,
          routeMode: opts.routeMode,
          sessionId: opts.sessionId,
          provider: 'ipapi.co'
        })
      }
    }
  } catch (err) {
    errors.push(`ipapi.co: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (partial) {
    return finalizeGeo(partial, opts.mapFetcher)
  }

  const routeHint =
    opts.routeMode === 'proxy'
      ? '请检查当前账号绑定的代理是否在线可连通'
      : '请检查当前电脑网络或系统代理连接'
  throw new Error(`探测出口 IP 失败（${routeHint}）：${errors.slice(0, 2).join('；')}`)
}

/** 若 IP 探针返回了经纬度但缺少邮编（部分移动/亚洲 IP 常见），用 OSM 反向地理编码补全精确邮编 */
async function finalizeGeo(
  geo: IpGeoLocationInfo,
  mapFetcher: GeoHttpFetcher
): Promise<IpGeoLocationInfo> {
  if (geo.countryCode === 'HK') {
    if (!geo.postalCode) {
      geo.postalCode = '999077'
      geo.note = '香港地区官方无邮编，已填通用表单邮编 999077'
    }
    return geo
  }
  if (!geo.postalCode && geo.latitude !== undefined && geo.longitude !== undefined) {
    try {
      const url = `https://photon.komoot.io/reverse?lat=${geo.latitude.toFixed(5)}&lon=${geo.longitude.toFixed(5)}&limit=6`
      const data = (await fetchJsonSafe(
        mapFetcher,
        url,
        { 'User-Agent': MAP_USER_AGENT },
        5500
      )) as { features?: Array<{ properties?: Record<string, unknown> }> }
      const feats = Array.isArray(data?.features) ? data.features : []
      for (const f of feats) {
        const pc = cleanStr(f?.properties?.postcode)
        if (pc) {
          geo.postalCode = pc
          if (!geo.city) geo.city = cleanStr(f?.properties?.city || f?.properties?.district)
          break
        }
      }
    } catch {
      // ignore reverse lookup failure
    }
  }
  return geo
}

interface StreetCandidate {
  street: string
  houseNumber?: string
  city?: string
  state?: string
  stateCode?: string
  postcode?: string
}

function normalizePostalForCompare(postal: string): string {
  return postal.trim().toUpperCase().replace(/[\s-]+/g, '')
}

function isPostalCompatible(targetPostal: string, candidatePostal: string, cc: string): boolean {
  if (!targetPostal) return true
  if (!candidatePostal) return true
  const a = normalizePostalForCompare(targetPostal)
  const b = normalizePostalForCompare(candidatePostal)
  if (!a || !b) return true
  if (a === b) return true
  if (cc === 'US') {
    return a.slice(0, 5) === b.slice(0, 5)
  }
  if (cc === 'GB' || cc === 'CA') {
    // 匹配前段分区码（如 SW1A / M5V）
    const outA = targetPostal.trim().toUpperCase().split(/\s+/)[0] || a.slice(0, 3)
    const outB = candidatePostal.trim().toUpperCase().split(/\s+/)[0] || b.slice(0, 3)
    return outA === outB || b.startsWith(outA) || a.startsWith(outB)
  }
  if (cc === 'NL') {
    return a.slice(0, 4) === b.slice(0, 4)
  }
  return a.slice(0, Math.min(4, a.length)) === b.slice(0, Math.min(4, b.length))
}

function toZippopotamQuery(cc: string, rawPostal: string): string {
  const clean = rawPostal.trim().toUpperCase()
  if (cc === 'US') {
    const m = clean.match(/\d{5}/)
    return m ? m[0] : clean
  }
  if (cc === 'CA') {
    return clean.replace(/\s+/g, '').slice(0, 3)
  }
  if (cc === 'GB') {
    return clean.split(/\s+/)[0] || clean
  }
  if (cc === 'NL') {
    const m = clean.match(/\d{4}/)
    return m ? m[0] : clean
  }
  if (cc === 'JP') {
    const digits = clean.replace(/\D/g, '')
    if (digits.length === 7) return `${digits.slice(0, 3)}-${digits.slice(3)}`
    return clean
  }
  return clean
}

function formatStreetLine(cc: string, street: string, houseNumber?: string): string {
  const st = street.trim()
  const hn = (houseNumber || '').trim()
  if (!st) return ''
  // 若街道文本自身已含门牌号则直接返回
  if (/^\d+\s+/.test(st) || /\s+\d+[A-Za-z]?$/.test(st)) return st
  const num = hn || String(randomInt(12, 980))
  if (cc === 'DE' || cc === 'NL' || cc === 'AT' || cc === 'CH' || cc === 'PL' || cc === 'ES' || cc === 'IT') {
    return `${st} ${num}`
  }
  if (cc === 'JP') {
    return hn ? `${st} ${hn}` : `${st} ${randomInt(1, 18)}-${randomInt(1, 12)}`
  }
  if (cc === 'KR') {
    return hn ? `${st} ${hn}` : `${st} ${randomInt(10, 420)}`
  }
  return `${num} ${st}`
}

async function queryZippopotam(
  fetcher: GeoHttpFetcher,
  cc: string,
  postalCode: string
): Promise<{
  city?: string
  state?: string
  stateCode?: string
  latitude?: number
  longitude?: number
} | null> {
  if (!postalCode || cc === 'HK' || cc === 'SG' || cc === 'KR') return null
  const q = toZippopotamQuery(cc, postalCode)
  if (!q) return null
  try {
    const url = `https://api.zippopotam.us/${encodeURIComponent(cc.toLowerCase())}/${encodeURIComponent(q)}`
    const data = (await fetchJsonSafe(fetcher, url, { 'User-Agent': MAP_USER_AGENT }, 5500)) as {
      places?: Array<Record<string, unknown>>
    }
    const places = Array.isArray(data?.places) ? data.places : []
    if (places.length === 0) return null
    const picked = places[randomInt(0, places.length)]
    return {
      city: cleanStr(picked['place name']),
      state: cleanStr(picked.state),
      stateCode: cleanStr(picked['state abbreviation']).toUpperCase(),
      latitude: parseFiniteNum(picked.latitude),
      longitude: parseFiniteNum(picked.longitude)
    }
  } catch {
    return null
  }
}

async function queryPhotonCandidates(
  fetcher: GeoHttpFetcher,
  opts: {
    cc: string
    postalCode: string
    city: string
    latitude?: number
    longitude?: number
  }
): Promise<{
  candidates: StreetCandidate[]
  inferredCity?: string
  inferredState?: string
  inferredPostcode?: string
  inferredLat?: number
  inferredLon?: number
}> {
  const candidates: StreetCandidate[] = []
  let inferredCity = ''
  let inferredState = ''
  let inferredPostcode = ''
  let inferredLat: number | undefined
  let inferredLon: number | undefined
  const seenKey = new Set<string>()

  const pushFeature = (feat: {
    properties?: Record<string, unknown>
    geometry?: { coordinates?: unknown }
  }): void => {
    const p = feat?.properties
    if (!p) return
    const fcc = cleanStr(p.countrycode).toUpperCase()
    if (opts.cc && fcc && fcc !== opts.cc) return

    const coords = Array.isArray(feat?.geometry?.coordinates)
      ? (feat.geometry!.coordinates as unknown[])
      : null
    if (coords && coords.length >= 2 && inferredLat === undefined) {
      const lon = parseFiniteNum(coords[0])
      const lat = parseFiniteNum(coords[1])
      if (lat !== undefined && lon !== undefined) {
        inferredLat = lat
        inferredLon = lon
      }
    }

    const pc = cleanStr(p.postcode)
    const fCity = cleanStr(p.city || p.town || p.village || p.district || p.county)
    const fState = cleanStr(p.state)
    if (!inferredCity && fCity) inferredCity = fCity
    if (!inferredState && fState) inferredState = fState
    if (!inferredPostcode && pc) inferredPostcode = pc

    const streetName =
      cleanStr(p.street) ||
      (cleanStr(p.osm_key) === 'highway' ? cleanStr(p.name) : '')
    if (!streetName) return
    if (opts.postalCode && pc && !isPostalCompatible(opts.postalCode, pc, opts.cc)) return

    const houseNumber = cleanStr(p.housenumber) || undefined
    const dedupeKey = `${streetName.toLowerCase()}|${houseNumber || ''}`
    if (seenKey.has(dedupeKey)) return
    seenKey.add(dedupeKey)
    candidates.push({
      street: streetName,
      houseNumber,
      city: fCity || undefined,
      state: fState || undefined,
      postcode: pc || undefined
    })
  }

  // 1) 若已有经纬度，在同邮编片区内加微随机偏移做反向查街（每次点击自然换到同邮编不同街道！）
  if (opts.latitude !== undefined && opts.longitude !== undefined) {
    const jitterLat = (randomInt(-42, 43) / 10000) // ±0.0042° (~±450m)
    const jitterLon = (randomInt(-42, 43) / 10000)
    const attempts: Array<[number, number]> = [
      [opts.latitude + jitterLat, opts.longitude + jitterLon],
      [opts.latitude, opts.longitude]
    ]
    for (const [lat, lon] of attempts) {
      try {
        const url = `https://photon.komoot.io/reverse?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&limit=14&radius=1.5`
        const data = (await fetchJsonSafe(
          fetcher,
          url,
          { 'User-Agent': MAP_USER_AGENT },
          5500
        )) as {
          features?: Array<{ properties?: Record<string, unknown>; geometry?: { coordinates?: unknown } }>
        }
        if (Array.isArray(data?.features)) {
          for (const f of data.features) pushFeature(f)
        }
        if (candidates.length >= 3) break
      } catch {
        // try next
      }
    }
  }

  // 2) 若反向查街候选不足（或手动只输了邮编尚无经纬度），按邮编关键字查 Photon
  if (candidates.length < 2 && opts.postalCode) {
    try {
      const qParts = [opts.postalCode, opts.city, getCountryInfo(opts.cc)?.en || opts.cc].filter(
        Boolean
      )
      const url = `https://photon.komoot.io/api?q=${encodeURIComponent(qParts.join(' '))}&limit=15`
      const data = (await fetchJsonSafe(
        fetcher,
        url,
        { 'User-Agent': MAP_USER_AGENT },
        6000
      )) as {
        features?: Array<{ properties?: Record<string, unknown>; geometry?: { coordinates?: unknown } }>
      }
      if (Array.isArray(data?.features)) {
        for (const f of data.features) pushFeature(f)
      }
    } catch {
      // fallback to Nominatim below
    }
  }

  // 3) 若刚通过关键字拿到坐标但街道仍少，再补查一轮坐标附近街道
  if (candidates.length === 0 && inferredLat !== undefined && inferredLon !== undefined) {
    try {
      const jitterLat = randomInt(-35, 36) / 10000
      const jitterLon = randomInt(-35, 36) / 10000
      const url = `https://photon.komoot.io/reverse?lat=${(inferredLat + jitterLat).toFixed(5)}&lon=${(inferredLon + jitterLon).toFixed(5)}&limit=14&radius=1.5`
      const data = (await fetchJsonSafe(
        fetcher,
        url,
        { 'User-Agent': MAP_USER_AGENT },
        5500
      )) as {
        features?: Array<{ properties?: Record<string, unknown>; geometry?: { coordinates?: unknown } }>
      }
      if (Array.isArray(data?.features)) {
        for (const f of data.features) pushFeature(f)
      }
    } catch {
      // ignore
    }
  }

  return {
    candidates,
    inferredCity: inferredCity || undefined,
    inferredState: inferredState || undefined,
    inferredPostcode: inferredPostcode || undefined,
    inferredLat,
    inferredLon
  }
}

async function queryNominatimByPostal(
  fetcher: GeoHttpFetcher,
  opts: { cc: string; postalCode: string; city?: string }
): Promise<{
  candidates: StreetCandidate[]
  inferredCity?: string
  inferredState?: string
  inferredPostcode?: string
  inferredLat?: number
  inferredLon?: number
}> {
  const candidates: StreetCandidate[] = []
  let inferredCity = ''
  let inferredState = ''
  let inferredPostcode = ''
  let inferredLat: number | undefined
  let inferredLon: number | undefined
  if (!opts.postalCode) return { candidates }

  try {
    const params = new URLSearchParams({
      format: 'jsonv2',
      addressdetails: '1',
      limit: '10',
      postalcode: opts.postalCode
    })
    if (opts.cc) params.set('countrycodes', opts.cc.toLowerCase())
    if (opts.city) params.set('city', opts.city)
    const url = `https://nominatim.openstreetmap.org/search?${params.toString()}`
    const rows = (await fetchJsonSafe(
      fetcher,
      url,
      { 'User-Agent': MAP_USER_AGENT, 'Accept-Language': 'en' },
      6500
    )) as Array<Record<string, unknown>>
    if (!Array.isArray(rows)) return { candidates }

    for (const row of rows) {
      const addr = (row.address as Record<string, unknown> | undefined) ?? {}
      const rCity = cleanStr(addr.city || addr.town || addr.village || addr.suburb || addr.municipality || addr.county)
      const rState = cleanStr(addr.state || addr.region || addr.province)
      const rPc = cleanStr(addr.postcode)
      if (!inferredCity && rCity) inferredCity = rCity
      if (!inferredState && rState) inferredState = rState
      if (!inferredPostcode && rPc) inferredPostcode = rPc
      if (inferredLat === undefined) {
        inferredLat = parseFiniteNum(row.lat)
        inferredLon = parseFiniteNum(row.lon)
      }
      const road = cleanStr(addr.road || addr.pedestrian || addr.residential || addr.neighbourhood)
      if (road && isPostalCompatible(opts.postalCode, rPc, opts.cc)) {
        candidates.push({
          street: road,
          houseNumber: cleanStr(addr.house_number) || undefined,
          city: rCity || undefined,
          state: rState || undefined,
          postcode: rPc || undefined
        })
      }
    }
  } catch {
    // ignore Nominatim rate-limit or network error
  }
  return {
    candidates,
    inferredCity: inferredCity || undefined,
    inferredState: inferredState || undefined,
    inferredPostcode: inferredPostcode || undefined,
    inferredLat,
    inferredLon
  }
}

/**
 * 综合 Zippopotam + Photon + Nominatim，按国家与邮编解析真实城市、州/省与真实街道。
 * 若全部在线街道库暂不可用，仍返回精准邮编与城市/州信息，由上层填充本地化兜底街道。
 */
export async function lookupRealAddressForPostal(opts: {
  mapFetcher: GeoHttpFetcher
  countryCode: string
  postalCode: string
  city?: string
  state?: string
  stateCode?: string
  latitude?: number
  longitude?: number
  fallbackStreet: () => string
}): Promise<ResolvedPostalLocation> {
  const cc = (opts.countryCode || 'US').trim().toUpperCase()
  let postalCode = opts.postalCode.trim()
  let city = (opts.city || '').trim()
  let state = (opts.state || '').trim()
  let stateCode = (opts.stateCode || '').trim().toUpperCase()
  let lat = opts.latitude
  let lon = opts.longitude
  let zipVerified = false
  let note: string | undefined

  if (cc === 'HK' && !postalCode) {
    postalCode = '999077'
    note = '香港地区官方无邮编，已按常用表单填 999077'
  }

  // Step 1: Zippopotam 邮编官方核验（补齐标准城市、州缩写、坐标）
  const zipInfo = await queryZippopotam(opts.mapFetcher, cc, postalCode)
  if (zipInfo) {
    zipVerified = true
    if (zipInfo.city) city = zipInfo.city
    if (zipInfo.state) state = zipInfo.state
    if (zipInfo.stateCode) stateCode = zipInfo.stateCode
    if (zipInfo.latitude !== undefined) lat = zipInfo.latitude
    if (zipInfo.longitude !== undefined) lon = zipInfo.longitude
  }

  // Step 2: Photon 实时查真实街道（同邮编片区微随机偏移，每次换不同真实街道）
  const photon = await queryPhotonCandidates(opts.mapFetcher, {
    cc,
    postalCode,
    city,
    latitude: lat,
    longitude: lon
  })

  if (!city && photon.inferredCity) city = photon.inferredCity
  if (!state && photon.inferredState) state = photon.inferredState
  if (!postalCode && photon.inferredPostcode) postalCode = photon.inferredPostcode
  if (lat === undefined && photon.inferredLat !== undefined) lat = photon.inferredLat
  if (lon === undefined && photon.inferredLon !== undefined) lon = photon.inferredLon

  let allCandidates = [...photon.candidates]

  // Step 3: 若 Photon 未拿到街道或城市信息（如新加坡/韩国邮编），补查 Nominatim
  if (allCandidates.length === 0 || !city) {
    const nom = await queryNominatimByPostal(opts.mapFetcher, {
      cc,
      postalCode,
      city: city || undefined
    })
    if (!city && nom.inferredCity) city = nom.inferredCity
    if (!state && nom.inferredState) state = nom.inferredState
    if (!postalCode && nom.inferredPostcode) postalCode = nom.inferredPostcode
    if (lat === undefined && nom.inferredLat !== undefined) lat = nom.inferredLat
    if (lon === undefined && nom.inferredLon !== undefined) lon = nom.inferredLon
    if (nom.candidates.length > 0) {
      allCandidates = [...allCandidates, ...nom.candidates]
      zipVerified = true
    } else if (nom.inferredLat !== undefined && nom.inferredLon !== undefined && allCandidates.length === 0) {
      // 拿到 Nominatim 坐标后再用 Photon 附近查真实街道（极适合新加坡 6 位邮编）
      const photon2 = await queryPhotonCandidates(opts.mapFetcher, {
        cc,
        postalCode,
        city,
        latitude: nom.inferredLat,
        longitude: nom.inferredLon
      })
      if (photon2.candidates.length > 0) {
        allCandidates = [...allCandidates, ...photon2.candidates]
      }
    }
  }

  // 优先选带真实门牌号的街道候选；同时保留同邮编内的随机多样性
  const withHouseNo = allCandidates.filter((c) => Boolean(c.houseNumber))
  const pool = withHouseNo.length > 0 ? withHouseNo : allCandidates
  const chosen = pool.length > 0 ? pool[randomInt(0, pool.length)] : null

  if (chosen) {
    if (!city && chosen.city) city = chosen.city
    if (!state && chosen.state) state = chosen.state
    if (!postalCode && chosen.postcode) postalCode = chosen.postcode
  }

  // 标准化美/加州省名与缩写
  if (cc === 'US') {
    const norm = normalizeUsState(state, stateCode)
    state = norm.state
    stateCode = norm.stateCode
  } else if (cc === 'CA') {
    const norm = normalizeCaProvince(state, stateCode)
    state = norm.state
    stateCode = norm.stateCode
  } else if (cc === 'SG') {
    city = city || 'Singapore'
    state = state || 'Singapore'
    stateCode = stateCode || 'SG'
  } else if (cc === 'HK') {
    city = city || 'Hong Kong'
    state = state || 'Hong Kong'
    stateCode = stateCode || 'HK'
  }

  const streetLine = chosen
    ? formatStreetLine(cc, chosen.street, chosen.houseNumber)
    : opts.fallbackStreet()

  let source: AddressGenerationSource
  let sourceLabel: string
  if (chosen) {
    source = 'real_street'
    sourceLabel = chosen.houseNumber ? '真实街道与门牌' : '真实街道匹配'
  } else if (zipVerified) {
    source = 'zip_verified'
    sourceLabel = '官方邮编核验'
  } else {
    source = 'geo_fallback'
    sourceLabel = 'IP 归属匹配'
  }

  return {
    countryCode: cc,
    countryName: formatCountryDisplayName(cc),
    city: city || state || getCountryInfo(cc)?.en || cc,
    state: state || city || '',
    stateCode,
    postalCode,
    street: streetLine,
    houseNumber: chosen?.houseNumber,
    latitude: lat,
    longitude: lon,
    source,
    sourceLabel,
    note
  }
}
