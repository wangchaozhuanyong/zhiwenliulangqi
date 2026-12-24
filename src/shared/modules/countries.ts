// 全球主流代理与云账号国家/地区统一目录（前后端共享：支持国旗、中文名、英文名、拼音首字母检索、默认时区与语言对齐）

export interface CountryCatalogEntry {
  /** ISO 3166-1 alpha-2 大写代码 */
  code: string
  /** 国旗 Emoji */
  flag: string
  /** 中文常用名 */
  zh: string
  /** 英文常用名 */
  en: string
  /** 拼音与缩写关键词（支持输入 xjp 搜新加坡、adly 搜澳大利亚、bx 搜巴西等） */
  pinyin: string
  /** 默认 IANA 时区（供代理池与 C++ 指纹内核自动对齐） */
  timezone: string
  /** 默认浏览器区域语言 */
  locale: string
  /** 默认 HTTP Accept-Language */
  acceptLanguage: string
}

export const MAJOR_COUNTRIES: readonly CountryCatalogEntry[] = [
  // 核心高频主流国家排最前
  {
    code: 'US',
    flag: '🇺🇸',
    zh: '美国',
    en: 'United States',
    pinyin: 'meiguo mg usa america',
    timezone: 'America/Los_Angeles',
    locale: 'en-US',
    acceptLanguage: 'en-US,en;q=0.9'
  },
  {
    code: 'SG',
    flag: '🇸🇬',
    zh: '新加坡',
    en: 'Singapore',
    pinyin: 'xinjiapo xjp sg',
    timezone: 'Asia/Singapore',
    locale: 'en-SG',
    acceptLanguage: 'en-SG,en;q=0.9,zh-SG;q=0.8'
  },
  {
    code: 'KR',
    flag: '🇰🇷',
    zh: '韩国',
    en: 'South Korea',
    pinyin: 'hanguo hg kr korea',
    timezone: 'Asia/Seoul',
    locale: 'ko-KR',
    acceptLanguage: 'ko-KR,ko;q=0.9,en;q=0.8'
  },
  {
    code: 'JP',
    flag: '🇯🇵',
    zh: '日本',
    en: 'Japan',
    pinyin: 'riben rb jp japan',
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'BR',
    flag: '🇧🇷',
    zh: '巴西',
    en: 'Brazil',
    pinyin: 'baxi bx br brazil',
    timezone: 'America/Sao_Paulo',
    locale: 'pt-BR',
    acceptLanguage: 'pt-BR,pt;q=0.9,en;q=0.8'
  },
  {
    code: 'AU',
    flag: '🇦🇺',
    zh: '澳大利亚',
    en: 'Australia',
    pinyin: 'aodaliya adly aozhou az au',
    timezone: 'Australia/Sydney',
    locale: 'en-AU',
    acceptLanguage: 'en-AU,en;q=0.9'
  },
  {
    code: 'GB',
    flag: '🇬🇧',
    zh: '英国',
    en: 'United Kingdom',
    pinyin: 'yingguo yg uk gb britain',
    timezone: 'Europe/London',
    locale: 'en-GB',
    acceptLanguage: 'en-GB,en;q=0.9'
  },
  {
    code: 'CA',
    flag: '🇨🇦',
    zh: '加拿大',
    en: 'Canada',
    pinyin: 'jianada jnd ca',
    timezone: 'America/Toronto',
    locale: 'en-CA',
    acceptLanguage: 'en-CA,en;q=0.9'
  },
  {
    code: 'DE',
    flag: '🇩🇪',
    zh: '德国',
    en: 'Germany',
    pinyin: 'deguo dg de',
    timezone: 'Europe/Berlin',
    locale: 'de-DE',
    acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8'
  },
  {
    code: 'MY',
    flag: '🇲🇾',
    zh: '马来西亚',
    en: 'Malaysia',
    pinyin: 'malaixiya mlxy ma my',
    timezone: 'Asia/Kuala_Lumpur',
    locale: 'en-MY',
    acceptLanguage: 'en-MY,en;q=0.9,ms-MY;q=0.8'
  },
  {
    code: 'HK',
    flag: '🇭🇰',
    zh: '中国香港',
    en: 'Hong Kong',
    pinyin: 'xianggang xg hk',
    timezone: 'Asia/Hong_Kong',
    locale: 'zh-HK',
    acceptLanguage: 'zh-HK,zh;q=0.9,en;q=0.8'
  },
  {
    code: 'TW',
    flag: '🇹🇼',
    zh: '中国台湾',
    en: 'Taiwan',
    pinyin: 'taiwan tw',
    timezone: 'Asia/Taipei',
    locale: 'zh-TW',
    acceptLanguage: 'zh-TW,zh;q=0.9,en;q=0.8'
  },
  // 欧洲主流
  {
    code: 'FR',
    flag: '🇫🇷',
    zh: '法国',
    en: 'France',
    pinyin: 'faguo fg fr',
    timezone: 'Europe/Paris',
    locale: 'fr-FR',
    acceptLanguage: 'fr-FR,fr;q=0.9,en;q=0.8'
  },
  {
    code: 'NL',
    flag: '🇳🇱',
    zh: '荷兰',
    en: 'Netherlands',
    pinyin: 'helan hl nl',
    timezone: 'Europe/Amsterdam',
    locale: 'nl-NL',
    acceptLanguage: 'nl-NL,nl;q=0.9,en;q=0.8'
  },
  {
    code: 'IT',
    flag: '🇮🇹',
    zh: '意大利',
    en: 'Italy',
    pinyin: 'yidali ydl it',
    timezone: 'Europe/Rome',
    locale: 'it-IT',
    acceptLanguage: 'it-IT,it;q=0.9,en;q=0.8'
  },
  {
    code: 'ES',
    flag: '🇪🇸',
    zh: '西班牙',
    en: 'Spain',
    pinyin: 'xibanya xby es',
    timezone: 'Europe/Madrid',
    locale: 'es-ES',
    acceptLanguage: 'es-ES,es;q=0.9,en;q=0.8'
  },
  {
    code: 'CH',
    flag: '🇨🇭',
    zh: '瑞士',
    en: 'Switzerland',
    pinyin: 'ruishi rs ch',
    timezone: 'Europe/Zurich',
    locale: 'de-CH',
    acceptLanguage: 'de-CH,de;q=0.9,en;q=0.8'
  },
  {
    code: 'SE',
    flag: '🇸🇪',
    zh: '瑞典',
    en: 'Sweden',
    pinyin: 'ruidian rd se',
    timezone: 'Europe/Stockholm',
    locale: 'sv-SE',
    acceptLanguage: 'sv-SE,sv;q=0.9,en;q=0.8'
  },
  {
    code: 'PL',
    flag: '🇵🇱',
    zh: '波兰',
    en: 'Poland',
    pinyin: 'bolan bl pl',
    timezone: 'Europe/Warsaw',
    locale: 'pl-PL',
    acceptLanguage: 'pl-PL,pl;q=0.9,en;q=0.8'
  },
  {
    code: 'IE',
    flag: '🇮🇪',
    zh: '爱尔兰',
    en: 'Ireland',
    pinyin: 'aierlan ael ie',
    timezone: 'Europe/Dublin',
    locale: 'en-IE',
    acceptLanguage: 'en-IE,en;q=0.9'
  },
  // 亚太与东南亚
  {
    code: 'IN',
    flag: '🇮🇳',
    zh: '印度',
    en: 'India',
    pinyin: 'yindu yd in',
    timezone: 'Asia/Kolkata',
    locale: 'en-IN',
    acceptLanguage: 'en-IN,en;q=0.9,hi-IN;q=0.8'
  },
  {
    code: 'TH',
    flag: '🇹🇭',
    zh: '泰国',
    en: 'Thailand',
    pinyin: 'taiguo tg th',
    timezone: 'Asia/Bangkok',
    locale: 'th-TH',
    acceptLanguage: 'th-TH,th;q=0.9,en;q=0.8'
  },
  {
    code: 'VN',
    flag: '🇻🇳',
    zh: '越南',
    en: 'Vietnam',
    pinyin: 'yuenan yn vn',
    timezone: 'Asia/Ho_Chi_Minh',
    locale: 'vi-VN',
    acceptLanguage: 'vi-VN,vi;q=0.9,en;q=0.8'
  },
  {
    code: 'PH',
    flag: '🇵🇭',
    zh: '菲律宾',
    en: 'Philippines',
    pinyin: 'feilvbin flb ph',
    timezone: 'Asia/Manila',
    locale: 'en-PH',
    acceptLanguage: 'en-PH,en;q=0.9'
  },
  {
    code: 'ID',
    flag: '🇮🇩',
    zh: '印尼',
    en: 'Indonesia',
    pinyin: 'yinni yn yindunixiya id',
    timezone: 'Asia/Jakarta',
    locale: 'id-ID',
    acceptLanguage: 'id-ID,id;q=0.9,en;q=0.8'
  },
  {
    code: 'NZ',
    flag: '🇳🇿',
    zh: '新西兰',
    en: 'New Zealand',
    pinyin: 'xinxilan xxl nz',
    timezone: 'Pacific/Auckland',
    locale: 'en-NZ',
    acceptLanguage: 'en-NZ,en;q=0.9'
  },
  // 美洲与中东欧
  {
    code: 'MX',
    flag: '🇲🇽',
    zh: '墨西哥',
    en: 'Mexico',
    pinyin: 'moxige mxg mx',
    timezone: 'America/Mexico_City',
    locale: 'es-MX',
    acceptLanguage: 'es-MX,es;q=0.9,en;q=0.8'
  },
  {
    code: 'AR',
    flag: '🇦🇷',
    zh: '阿根廷',
    en: 'Argentina',
    pinyin: 'agenting agt ar',
    timezone: 'America/Argentina/Buenos_Aires',
    locale: 'es-AR',
    acceptLanguage: 'es-AR,es;q=0.9,en;q=0.8'
  },
  {
    code: 'CL',
    flag: '🇨🇱',
    zh: '智利',
    en: 'Chile',
    pinyin: 'zhili zl cl',
    timezone: 'America/Santiago',
    locale: 'es-CL',
    acceptLanguage: 'es-CL,es;q=0.9,en;q=0.8'
  },
  {
    code: 'CO',
    flag: '🇨🇴',
    zh: '哥伦比亚',
    en: 'Colombia',
    pinyin: 'gelunbiya glby co',
    timezone: 'America/Bogota',
    locale: 'es-CO',
    acceptLanguage: 'es-CO,es;q=0.9,en;q=0.8'
  },
  {
    code: 'TR',
    flag: '🇹🇷',
    zh: '土耳其',
    en: 'Turkey',
    pinyin: 'tuerqi teq tr',
    timezone: 'Europe/Istanbul',
    locale: 'tr-TR',
    acceptLanguage: 'tr-TR,tr;q=0.9,en;q=0.8'
  },
  {
    code: 'AE',
    flag: '🇦🇪',
    zh: '阿联酋',
    en: 'UAE',
    pinyin: 'alianqiu alq dibai db ae uae',
    timezone: 'Asia/Dubai',
    locale: 'en-AE',
    acceptLanguage: 'en-AE,en;q=0.9,ar-AE;q=0.8'
  }
] as const

const COUNTRY_BY_CODE = new Map<string, CountryCatalogEntry>()
for (const entry of MAJOR_COUNTRIES) {
  COUNTRY_BY_CODE.set(entry.code, entry)
}
// 兼容常见别名 UK -> GB
const gbEntry = COUNTRY_BY_CODE.get('GB')
if (gbEntry) {
  COUNTRY_BY_CODE.set('UK', gbEntry)
}

export function getCountryInfo(code: string | undefined): CountryCatalogEntry | undefined {
  if (!code) return undefined
  return COUNTRY_BY_CODE.get(code.trim().toUpperCase())
}

export function formatCountryDisplay(code: string | undefined, opts?: { withFlag?: boolean }): string {
  const clean = (code ?? '').trim().toUpperCase()
  if (!clean) return '未标国家'
  const info = COUNTRY_BY_CODE.get(clean)
  if (!info) return clean
  return opts?.withFlag ? `${info.flag} ${info.zh} (${info.code})` : `${info.code} ${info.zh}`
}

export function getDefaultTimezoneForCountry(code: string | undefined): string {
  return getCountryInfo(code)?.timezone ?? 'America/Los_Angeles'
}
