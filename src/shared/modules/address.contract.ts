// 多国地址/测试资料生成器与常用地址库共享契约（基于 MIT 开源 @faker-js/faker + 13 国城市/邮编映射）

export type AddressCountryCode =
  'US' | 'GB' | 'CA' | 'AU' | 'JP' | 'SG' | 'MY' | 'HK' | 'TW' | 'DE' | 'FR' | 'NL' | 'KR'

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

export interface FillAddressFieldResult {
  ok: boolean
  inserted?: boolean
  reason?: string
  error?: string
}

export const ADDRESS_CHANNELS = {
  listCountries: 'clouddock:address:list-countries',
  generate: 'clouddock:address:generate',
  listSaved: 'clouddock:address:list-saved',
  createSaved: 'clouddock:address:create-saved',
  updateSaved: 'clouddock:address:update-saved',
  deleteSaved: 'clouddock:address:delete-saved',
  fillText: 'clouddock:address:fill-text',
  savedChanged: 'clouddock:address:saved-changed'
} as const
