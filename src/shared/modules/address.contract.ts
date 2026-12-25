// 多国地址/测试资料生成器与常用地址库共享契约（基于 MIT 开源 @faker-js/faker + 13 国城市/邮编映射）

export type PresetAddressCountryCode =
  | 'US'
  | 'GB'
  | 'CA'
  | 'AU'
  | 'JP'
  | 'SG'
  | 'MY'
  | 'HK'
  | 'TW'
  | 'DE'
  | 'FR'
  | 'NL'
  | 'KR'

export type AddressCountryCode = PresetAddressCountryCode | (string & {})

export type AddressGenerationSource = 'real_street' | 'zip_verified' | 'geo_fallback'

export interface IpGeoLocationInfo {
  ip: string
  countryCode: string
  countryName: string
  region: string
  regionCode: string
  city: string
  postalCode: string
  latitude?: number
  longitude?: number
  timezone?: string
  routeMode: 'proxy' | 'direct'
  sessionId?: string
  provider: string
  note?: string
}

export interface AddressCityPreset {
  id: string
  city: string
  cityZh: string
  state: string
  stateCode: string
  taxFree?: boolean
}

export interface AddressCountryOption {
  code: AddressCountryCode
  nameZh: string
  nameEn: string
  flag: string
  dialCode: string
  hasTaxFree?: boolean
  cities: AddressCityPreset[]
}

export interface AddressProfileData {
  countryCode: AddressCountryCode
  countryName: string
  /** 基本资料 */
  fullName: string
  firstName: string
  lastName: string
  gender: 'Male' | 'Female'
  title: string
  birthday: string
  /** 地址与联络 */
  street: string
  city: string
  state: string
  stateCode: string
  postalCode: string
  phone: string
  email: string
  /** 账号与就业 */
  username: string
  password: string
  occupation: string
  company: string
  /** 官方标准沙盒测试卡（仅用于前端/沙盒表单校验，非真实可用银行卡） */
  testCardBrand: string
  testCardNumber: string
  testCardExpiry: string
  testCardCvv: string
}

export interface SavedAddressRecord extends AddressProfileData {
  id: string
  /** 常用地址自定义名称（如「美国俄勒冈免税州」「英国伦敦主地址」） */
  alias: string
  note: string
  pinned: boolean
  /** 可选绑定的工作台账号窗口 sessionId */
  sessionId: string | null
  createdAt: number
  updatedAt: number
}

export interface GenerateAddressPayload {
  countryCode?: AddressCountryCode
  cityId?: string
  taxFreeOnly?: boolean
}

export interface GenerateByIpPayload {
  /** 目标浏览器账号 sessionId（缺省优先当前右侧运行的真内核浏览器） */
  preferredSessionId?: string | null
  /** 手动指定邮编（传入时跳过 IP 探针，直接按该邮编反查真实城市/州省与真实街道） */
  manualPostalCode?: string
  /** 手动指定邮编时的国家代码（如 US / SG / JP / GB） */
  countryCode?: string
  /** 复用最近一次已探测的 IP 归属信息（同邮编快速换一条真实街道，无需重复查 IP） */
  cachedGeo?: IpGeoLocationInfo | null
  /** 强制重新探测当前右侧浏览器真实出口 IP（如动态 IP 轮换后） */
  forceRefreshIp?: boolean
}

export interface GenerateByIpResult {
  ok: boolean
  profile?: AddressProfileData
  geo?: IpGeoLocationInfo
  source?: AddressGenerationSource
  sourceLabel?: string
  note?: string
  error?: string
}

export interface CreateSavedAddressPayload extends Partial<AddressProfileData> {
  alias?: string
  note?: string
  pinned?: boolean
  sessionId?: string | null
}

export interface UpdateSavedAddressPayload extends Partial<AddressProfileData> {
  id: string
  alias?: string
  note?: string
  pinned?: boolean
  sessionId?: string | null
}

export interface SavedAddressActionResult {
  ok: boolean
  item?: SavedAddressRecord
  items?: SavedAddressRecord[]
  error?: string
}

export type FillAddressFieldHint =
  | 'postal'
  | 'street'
  | 'city'
  | 'state'
  | 'phone'
  | 'email'
  | 'fullName'
  | 'firstName'
  | 'lastName'

export interface FillAddressFieldResult {
  ok: boolean
  inserted?: boolean
  reason?: string
  error?: string
}

export const ADDRESS_CHANNELS = {
  listCountries: 'clouddock:address:list-countries',
  generate: 'clouddock:address:generate',
  generateByIp: 'clouddock:address:generate-by-ip',
  listSaved: 'clouddock:address:list-saved',
  createSaved: 'clouddock:address:create-saved',
  updateSaved: 'clouddock:address:update-saved',
  deleteSaved: 'clouddock:address:delete-saved',
  fillText: 'clouddock:address:fill-text',
  savedChanged: 'clouddock:address:saved-changed'
} as const
