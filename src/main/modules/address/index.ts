// 模块 8：多国地址/测试资料生成器与常用地址库引擎
// 基于 MIT 开源 @faker-js/faker + 13 国真实城市/州省/邮编/区号映射；
// 测试卡区块仅提供公开文档标准的沙盒测试卡号（仅用于前端/沙盒表单校验，非真实银行卡）。

import { clipboard, ipcMain, net, session, type BrowserWindow, type WebContents } from 'electron'
import { randomBytes, randomInt } from 'node:crypto'
import {
  fakerDE,
  fakerEN,
  fakerEN_AU,
  fakerEN_CA,
  fakerEN_GB,
  fakerEN_US,
  fakerFR,
  fakerJA,
  fakerKO,
  fakerNL,
  fakerZH_TW,
  type Faker
} from '@faker-js/faker'
import {
  ADDRESS_CHANNELS,
  getCountryInfo,
  type AddressCityPreset,
  type AddressCountryCode,
  type AddressCountryOption,
  type AddressProfileData,
  type CreateSavedAddressPayload,
  type FillAddressFieldHint,
  type FillAddressFieldResult,
  type GenerateAddressPayload,
  type GenerateByIpPayload,
  type GenerateByIpResult,
  type IpGeoLocationInfo,
  type RunningBrowserWindowInfo,
  type SavedAddressActionResult,
  type SavedAddressRecord,
  type UpdateSavedAddressPayload
} from '../../../shared/modules'
import { partitionFor } from '../../browser/registry'
import { fillIntoCdpBrowser, fillIntoWebContents } from '../fill-helper'
import { assertMainWindowSender } from '../ipc-guard'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { ProxyPoolModule } from '../proxy-pool'
import type { CloudDockStorage } from '../storage'
import {
  COUNTRY_DIAL_CODES,
  lookupRealAddressForPostal,
  normalizeCaProvince,
  normalizeUsState,
  probeExitIpGeo,
  type GeoHttpFetcher
} from './geo-address'

interface InternalCityPreset extends AddressCityPreset {
  streets: string[]
  postcodes: string[]
  areaCodes: string[]
  phoneTemplate?: string
}

interface InternalCountryConfig {
  code: AddressCountryCode
  nameZh: string
  nameEn: string
  flag: string
  dialCode: string
  hasTaxFree?: boolean
  faker: Faker
  cities: InternalCityPreset[]
}

const COUNTRY_CONFIGS: InternalCountryConfig[] = [
  {
    code: 'US',
    nameZh: '美国',
    nameEn: 'United States',
    flag: '🇺🇸',
    dialCode: '+1',
    hasTaxFree: true,
    faker: fakerEN_US,
    cities: [
      {
        id: 'us-portland-or',
        city: 'Portland',
        cityZh: '波特兰（免税州）',
        state: 'Oregon',
        stateCode: 'OR',
        taxFree: true,
        streets: [
          'SW Morrison St',
          'NW Glisan St',
          'SE Hawthorne Blvd',
          'NE Broadway St',
          'SW 5th Ave'
        ],
        postcodes: ['97204', '97205', '97209', '97214', '97232'],
        areaCodes: ['503', '971']
      },
      {
        id: 'us-wilmington-de',
        city: 'Wilmington',
        cityZh: '威尔明顿（免税州）',
        state: 'Delaware',
        stateCode: 'DE',
        taxFree: true,
        streets: ['N Market St', 'W 10th St', 'Delaware Ave', 'N King St', 'Tatnall St'],
        postcodes: ['19801', '19802', '19805', '19806', '19808'],
        areaCodes: ['302']
      },
      {
        id: 'us-billings-mt',
        city: 'Billings',
        cityZh: '比灵斯（免税州）',
        state: 'Montana',
        stateCode: 'MT',
        taxFree: true,
        streets: ['N Broadway', 'Montana Ave', 'Grand Ave', 'Central Ave', '1st Ave N'],
        postcodes: ['59101', '59102', '59105', '59106'],
        areaCodes: ['406']
      },
      {
        id: 'us-manchester-nh',
        city: 'Manchester',
        cityZh: '曼彻斯特（免税州）',
        state: 'New Hampshire',
        stateCode: 'NH',
        taxFree: true,
        streets: ['Elm St', 'Hanover St', 'Bridge St', 'Chestnut St', 'Granite St'],
        postcodes: ['03101', '03102', '03103', '03104'],
        areaCodes: ['603']
      },
      {
        id: 'us-anchorage-ak',
        city: 'Anchorage',
        cityZh: '安克雷奇（免税州）',
        state: 'Alaska',
        stateCode: 'AK',
        taxFree: true,
        streets: ['W 4th Ave', 'C St', 'Northern Lights Blvd', 'Spenard Rd', 'E Tudor Rd'],
        postcodes: ['99501', '99503', '99507', '99508'],
        areaCodes: ['907']
      },
      {
        id: 'us-los-angeles-ca',
        city: 'Los Angeles',
        cityZh: '洛杉矶',
        state: 'California',
        stateCode: 'CA',
        streets: [
          'Wilshire Blvd',
          'Sunset Blvd',
          'Santa Monica Blvd',
          'S Figueroa St',
          'Melrose Ave'
        ],
        postcodes: ['90012', '90015', '90017', '90028', '90036'],
        areaCodes: ['213', '310', '323']
      },
      {
        id: 'us-san-jose-ca',
        city: 'San Jose',
        cityZh: '圣何塞',
        state: 'California',
        stateCode: 'CA',
        streets: [
          'N 1st St',
          'W Santa Clara St',
          'Stevens Creek Blvd',
          'Alameda Way',
          'Bascom Ave'
        ],
        postcodes: ['95110', '95112', '95113', '95128', '95134'],
        areaCodes: ['408', '669']
      },
      {
        id: 'us-new-york-ny',
        city: 'New York',
        cityZh: '纽约',
        state: 'New York',
        stateCode: 'NY',
        streets: ['W 34th St', 'Broadway', 'Lexington Ave', 'Madison Ave', 'Bleecker St'],
        postcodes: ['10001', '10003', '10011', '10016', '10018'],
        areaCodes: ['212', '646', '917']
      },
      {
        id: 'us-seattle-wa',
        city: 'Seattle',
        cityZh: '西雅图',
        state: 'Washington',
        stateCode: 'WA',
        streets: ['Pine St', '4th Ave', 'Westlake Ave N', 'Denny Way', 'Pike St'],
        postcodes: ['98101', '98104', '98109', '98121'],
        areaCodes: ['206']
      },
      {
        id: 'us-austin-tx',
        city: 'Austin',
        cityZh: '奥斯汀',
        state: 'Texas',
        stateCode: 'TX',
        streets: ['Congress Ave', 'W 6th St', 'S Lamar Blvd', 'Guadalupe St', 'E Cesar Chavez St'],
        postcodes: ['78701', '78702', '78704', '78705'],
        areaCodes: ['512', '737']
      }
    ]
  },
  {
    code: 'GB',
    nameZh: '英国',
    nameEn: 'United Kingdom',
    flag: '🇬🇧',
    dialCode: '+44',
    faker: fakerEN_GB,
    cities: [
      {
        id: 'gb-london',
        city: 'London',
        cityZh: '伦敦',
        state: 'England',
        stateCode: 'ENG',
        streets: ['Gerrard St', 'Baker St', 'Oxford St', 'Fleet St', 'High Holborn', 'King Street'],
        postcodes: ['EC4V 2TQ', 'W1D 3QU', 'WC1V 7AA', 'NW1 6XE', 'SE1 9GF', 'SW1A 2AA'],
        areaCodes: ['20', '77', '78', '79']
      },
      {
        id: 'gb-manchester',
        city: 'Manchester',
        cityZh: '曼彻斯特',
        state: 'England',
        stateCode: 'ENG',
        streets: ['Deansgate', 'Market St', 'Oxford Rd', 'Portland St', 'King St'],
        postcodes: ['M1 4BT', 'M2 5DB', 'M3 2BW', 'M4 1LE'],
        areaCodes: ['161', '77', '78']
      },
      {
        id: 'gb-birmingham',
        city: 'Birmingham',
        cityZh: '伯明翰',
        state: 'England',
        stateCode: 'ENG',
        streets: ['New St', 'Colmore Row', 'Broad St', 'Corporation St', 'Temple St'],
        postcodes: ['B2 4QA', 'B3 2BJ', 'B1 2HF', 'B4 6AA'],
        areaCodes: ['121', '77', '79']
      },
      {
        id: 'gb-oxford',
        city: 'Oxford',
        cityZh: '牛津',
        state: 'England',
        stateCode: 'ENG',
        streets: ['High St', 'Cornmarket St', 'Broad St', 'George St', 'St Aldates'],
        postcodes: ['OX1 2JD', 'OX1 4BG', 'OX1 3AZ', 'OX1 1BP'],
        areaCodes: ['1865', '77']
      },
      {
        id: 'gb-cambridge',
        city: 'Cambridge',
        cityZh: '剑桥',
        state: 'England',
        stateCode: 'ENG',
        streets: ['King’s Parade', 'Trinity St', 'Regent St', 'Mill Rd', 'Hills Rd'],
        postcodes: ['CB2 1TN', 'CB1 2QA', 'CB2 1SJ', 'CB1 1PT'],
        areaCodes: ['1223', '78']
      },
      {
        id: 'gb-edinburgh',
        city: 'Edinburgh',
        cityZh: '爱丁堡',
        state: 'Scotland',
        stateCode: 'SCT',
        streets: ['Princes St', 'George St', 'Rose St', 'Lothian Rd', 'High St'],
        postcodes: ['EH1 2NG', 'EH2 2EQ', 'EH1 1SR', 'EH3 9BZ'],
        areaCodes: ['131', '77']
      }
    ]
  },
  {
    code: 'CA',
    nameZh: '加拿大',
    nameEn: 'Canada',
    flag: '🇨🇦',
    dialCode: '+1',
    faker: fakerEN_CA,
    cities: [
      {
        id: 'ca-toronto',
        city: 'Toronto',
        cityZh: '多伦多',
        state: 'Ontario',
        stateCode: 'ON',
        streets: ['King St W', 'Bay St', 'Yonge St', 'Queen St W', 'Bloor St W'],
        postcodes: ['M5V 2T6', 'M5H 2N2', 'M4W 1A8', 'M5S 1A1'],
        areaCodes: ['416', '647']
      },
      {
        id: 'ca-vancouver',
        city: 'Vancouver',
        cityZh: '温哥华',
        state: 'British Columbia',
        stateCode: 'BC',
        streets: ['Robson St', 'W Georgia St', 'Granville St', 'Burrard St', 'Davie St'],
        postcodes: ['V6B 1A1', 'V6E 2Y3', 'V6Z 1Y6', 'V6C 2X8'],
        areaCodes: ['604', '778']
      },
      {
        id: 'ca-calgary',
        city: 'Calgary',
        cityZh: '卡尔加里',
        state: 'Alberta',
        stateCode: 'AB',
        streets: ['8 Ave SW', 'Stephen Ave', '17 Ave SW', 'Centre St N'],
        postcodes: ['T2P 1J9', 'T2R 0C6', 'T2P 2Y5'],
        areaCodes: ['403', '587']
      }
    ]
  },
  {
    code: 'AU',
    nameZh: '澳大利亚',
    nameEn: 'Australia',
    flag: '🇦🇺',
    dialCode: '+61',
    faker: fakerEN_AU,
    cities: [
      {
        id: 'au-sydney',
        city: 'Sydney',
        cityZh: '悉尼',
        state: 'New South Wales',
        stateCode: 'NSW',
        streets: ['George St', 'Pitt St', 'Castlereagh St', 'Kent St', 'Market St'],
        postcodes: ['2000', '2007', '2010', '2060'],
        areaCodes: ['2', '4']
      },
      {
        id: 'au-melbourne',
        city: 'Melbourne',
        cityZh: '墨尔本',
        state: 'Victoria',
        stateCode: 'VIC',
        streets: ['Collins St', 'Bourke St', 'Flinders St', 'Swanston St', 'Elizabeth St'],
        postcodes: ['3000', '3004', '3006', '3008'],
        areaCodes: ['3', '4']
      }
    ]
  },
  {
    code: 'JP',
    nameZh: '日本',
    nameEn: 'Japan',
    flag: '🇯🇵',
    dialCode: '+81',
    faker: fakerJA,
    cities: [
      {
        id: 'jp-tokyo',
        city: 'Shibuya-ku',
        cityZh: '东京·涩谷区',
        state: 'Tokyo',
        stateCode: '13',
        streets: ['Dogenzaka 2-chome', 'Jinnan 1-chome', 'Jingumae 6-chome', 'Udagawacho'],
        postcodes: ['150-0001', '150-0041', '150-0042', '150-0043'],
        areaCodes: ['3', '90', '80']
      },
      {
        id: 'jp-osaka',
        city: 'Chuo-ku, Osaka',
        cityZh: '大阪·中央区',
        state: 'Osaka',
        stateCode: '27',
        streets: ['Shinsaibashisuji 1-chome', 'Namba 3-chome', 'Honmachi 2-chome'],
        postcodes: ['542-0085', '542-0076', '541-0053'],
        areaCodes: ['6', '90']
      }
    ]
  },
  {
    code: 'SG',
    nameZh: '新加坡',
    nameEn: 'Singapore',
    flag: '🇸🇬',
    dialCode: '+65',
    faker: fakerEN,
    cities: [
      {
        id: 'sg-central',
        city: 'Singapore',
        cityZh: '中央商务区 / 乌节路',
        state: 'Central Region',
        stateCode: 'SG',
        streets: ['Orchard Rd', 'Raffles Quay', 'Marina Blvd', 'Robinson Rd', 'Shenton Way'],
        postcodes: ['238858', '048583', '018981', '068897', '068809'],
        areaCodes: ['8', '9']
      }
    ]
  },
  {
    code: 'MY',
    nameZh: '马来西亚',
    nameEn: 'Malaysia',
    flag: '🇲🇾',
    dialCode: '+60',
    faker: fakerEN,
    cities: [
      {
        id: 'my-kuala-lumpur',
        city: 'Kuala Lumpur',
        cityZh: '吉隆坡',
        state: 'Kuala Lumpur',
        stateCode: 'KL',
        streets: [
          'Jalan Bukit Bintang',
          'Jalan Ampang',
          'Jalan Sultan Ismail',
          'Jalan Raja Chulan',
          'Jalan Tun Razak',
          'Jalan Imbi'
        ],
        postcodes: ['50088', '50200', '50250', '50450', '50470', '55100'],
        areaCodes: ['3', '12', '16', '17', '19']
      },
      {
        id: 'my-petaling-jaya',
        city: 'Petaling Jaya',
        cityZh: '八打灵再也',
        state: 'Selangor',
        stateCode: 'SGR',
        streets: [
          'Jalan Universiti',
          'Jalan Utara',
          'Jalan SS 2/55',
          'Persiaran Bandar Utama',
          'Jalan Damansara'
        ],
        postcodes: ['46200', '47301', '47400', '47800', '47810'],
        areaCodes: ['3', '12', '16', '17', '19']
      },
      {
        id: 'my-george-town',
        city: 'George Town',
        cityZh: '槟城·乔治市',
        state: 'Penang',
        stateCode: 'PNG',
        streets: [
          'Jalan Penang',
          'Jalan Macalister',
          'Jalan Burma',
          'Lebuh Pantai',
          'Persiaran Gurney'
        ],
        postcodes: ['10000', '10200', '10250', '10300', '10400'],
        areaCodes: ['4', '12', '16', '17']
      },
      {
        id: 'my-johor-bahru',
        city: 'Johor Bahru',
        cityZh: '新山',
        state: 'Johor',
        stateCode: 'JHR',
        streets: [
          'Jalan Wong Ah Fook',
          'Jalan Tun Abdul Razak',
          'Jalan Tebrau',
          'Jalan Ibrahim',
          'Jalan Skudai'
        ],
        postcodes: ['80000', '80100', '80200', '80250', '80300'],
        areaCodes: ['7', '12', '16', '19']
      },
      {
        id: 'my-kota-kinabalu',
        city: 'Kota Kinabalu',
        cityZh: '亚庇',
        state: 'Sabah',
        stateCode: 'SBH',
        streets: [
          'Jalan Gaya',
          'Jalan Tun Fuad Stephens',
          'Jalan Lintas',
          'Jalan Tuaran',
          'Jalan Coastal'
        ],
        postcodes: ['88000', '88100', '88200', '88300', '88400'],
        areaCodes: ['88', '13', '16', '19']
      },
      {
        id: 'my-kuching',
        city: 'Kuching',
        cityZh: '古晋',
        state: 'Sarawak',
        stateCode: 'SWK',
        streets: [
          'Jalan Padungan',
          'Jalan Tunku Abdul Rahman',
          'Jalan Tun Jugah',
          'Jalan Song',
          'Jalan Green'
        ],
        postcodes: ['93000', '93100', '93200', '93300', '93350'],
        areaCodes: ['82', '13', '16', '19']
      }
    ]
  },
  {
    code: 'HK',
    nameZh: '中国香港',
    nameEn: 'Hong Kong',
    flag: '🇭🇰',
    dialCode: '+852',
    faker: fakerEN,
    cities: [
      {
        id: 'hk-central',
        city: 'Central',
        cityZh: '中环 / 铜锣湾',
        state: 'Hong Kong Island',
        stateCode: 'HK',
        streets: [
          'Queen’s Road Central',
          'Des Voeux Road Central',
          'Hennessy Road',
          'Connaught Road'
        ],
        postcodes: ['999077'],
        areaCodes: ['5', '6', '9']
      },
      {
        id: 'hk-kowloon',
        city: 'Tsim Sha Tsui',
        cityZh: '尖沙咀 / 旺角',
        state: 'Kowloon',
        stateCode: 'KLN',
        streets: ['Nathan Road', 'Canton Road', 'Salisbury Road', 'Argyle Street'],
        postcodes: ['999077'],
        areaCodes: ['5', '6', '9']
      }
    ]
  },
  {
    code: 'TW',
    nameZh: '中国台湾',
    nameEn: 'Taiwan',
    flag: '🇹🇼',
    dialCode: '+886',
    faker: fakerZH_TW,
    cities: [
      {
        id: 'tw-taipei',
        city: 'Taipei City',
        cityZh: '台北市·信义/大安区',
        state: 'Taipei',
        stateCode: 'TPE',
        streets: [
          'Sec. 5, Xinyi Rd',
          'Sec. 4, Zhongxiao E. Rd',
          'Songren Rd',
          'Sec. 2, Dunhua S. Rd'
        ],
        postcodes: ['110', '106', '100', '104'],
        areaCodes: ['9']
      }
    ]
  },
  {
    code: 'DE',
    nameZh: '德国',
    nameEn: 'Germany',
    flag: '🇩🇪',
    dialCode: '+49',
    faker: fakerDE,
    cities: [
      {
        id: 'de-berlin',
        city: 'Berlin',
        cityZh: '柏林',
        state: 'Berlin',
        stateCode: 'BE',
        streets: ['Friedrichstraße', 'Torstraße', 'Kurfürstendamm', 'Unter den Linden'],
        postcodes: ['10117', '10119', '10719', '10178'],
        areaCodes: ['30', '176']
      },
      {
        id: 'de-frankfurt',
        city: 'Frankfurt am Main',
        cityZh: '法兰克福',
        state: 'Hesse',
        stateCode: 'HE',
        streets: ['Zeil', 'Goethestraße', 'Mainzer Landstraße', 'Kaiserstraße'],
        postcodes: ['60313', '60311', '60329', '60325'],
        areaCodes: ['69', '172']
      }
    ]
  },
  {
    code: 'FR',
    nameZh: '法国',
    nameEn: 'France',
    flag: '🇫🇷',
    dialCode: '+33',
    faker: fakerFR,
    cities: [
      {
        id: 'fr-paris',
        city: 'Paris',
        cityZh: '巴黎',
        state: 'Île-de-France',
        stateCode: 'IDF',
        streets: ['Rue de Rivoli', 'Boulevard Haussmann', 'Rue Saint-Honoré', 'Avenue Montaigne'],
        postcodes: ['75001', '75008', '75009', '75002'],
        areaCodes: ['1', '6']
      }
    ]
  },
  {
    code: 'NL',
    nameZh: '荷兰',
    nameEn: 'Netherlands',
    flag: '🇳🇱',
    dialCode: '+31',
    faker: fakerNL,
    cities: [
      {
        id: 'nl-amsterdam',
        city: 'Amsterdam',
        cityZh: '阿姆斯特丹',
        state: 'North Holland',
        stateCode: 'NH',
        streets: ['Damrak', 'Herengracht', 'Keizersgracht', 'Prinsengracht'],
        postcodes: ['1012 LG', '1015 BZ', '1016 EJ', '1017 JX'],
        areaCodes: ['20', '6']
      }
    ]
  },
  {
    code: 'KR',
    nameZh: '韩国',
    nameEn: 'South Korea',
    flag: '🇰🇷',
    dialCode: '+82',
    faker: fakerKO,
    cities: [
      {
        id: 'kr-seoul',
        city: 'Gangnam-gu, Seoul',
        cityZh: '首尔·江南区',
        state: 'Seoul',
        stateCode: '11',
        streets: ['Teheran-ro', 'Gangnam-daero', 'Bongeunsa-ro', 'Apgujeong-ro'],
        postcodes: ['06134', '06164', '06232', '06019'],
        areaCodes: ['10', '2']
      }
    ]
  }
]

// 公开文档标准沙盒测试卡（Stripe / ISO 测试号段，仅用于前端与支付沙盒表单校验，非真实可用银行卡）
const SANDBOX_TEST_CARDS = [
  { brand: 'Visa (Sandbox Test)', number: '4242 4242 4242 4242', cvvLen: 3 },
  { brand: 'Mastercard (Sandbox Test)', number: '5555 5555 5555 4444', cvvLen: 3 },
  { brand: 'Visa Debit (Sandbox Test)', number: '4000 0566 5566 5556', cvvLen: 3 },
  { brand: 'Amex (Sandbox Test)', number: '3782 8224 6310 005', cvvLen: 4 }
] as const

function pickOne<T>(arr: readonly T[]): T {
  return arr[randomInt(0, arr.length)]
}

function randomDigits(len: number): string {
  let out = ''
  for (let i = 0; i < len; i += 1) {
    out += String(randomInt(0, 10))
  }
  return out
}

function buildPhone(country: InternalCountryConfig, city: InternalCityPreset): string {
  const area = pickOne(city.areaCodes)
  switch (country.code) {
    case 'US':
    case 'CA':
      return `+1 (${area}) ${randomInt(200, 999)}-${randomDigits(4)}`
    case 'GB':
      return area.length === 2 && area.startsWith('7')
        ? `+44 ${area}${randomDigits(2)} ${randomDigits(6)}`
        : `+44 ${area} ${randomDigits(4)} ${randomDigits(4)}`
    case 'AU':
      return area === '4'
        ? `+61 4${randomDigits(2)} ${randomDigits(3)} ${randomDigits(3)}`
        : `+61 ${area} ${randomDigits(4)} ${randomDigits(4)}`
    case 'JP':
      return `+81 ${area}-${randomDigits(4)}-${randomDigits(4)}`
    case 'SG':
      return `+65 ${area}${randomDigits(3)} ${randomDigits(4)}`
    case 'MY':
      if (area === '3') {
        return `+60 3-${randomInt(2000, 9999)} ${randomDigits(4)}`
      }
      if (area.startsWith('8')) {
        return `+60 ${area}-${randomInt(200, 999)} ${randomDigits(3)}`
      }
      return `+60 ${area}-${randomInt(200, 999)} ${randomDigits(4)}`
    case 'HK':
      return `+852 ${area}${randomDigits(3)} ${randomDigits(4)}`
    case 'TW':
      return `+886 9${randomDigits(2)}-${randomDigits(3)}-${randomDigits(3)}`
    case 'DE':
      return `+49 ${area} ${randomDigits(7)}`
    case 'FR':
      return `+33 ${area} ${randomDigits(2)} ${randomDigits(2)} ${randomDigits(2)} ${randomDigits(2)}`
    case 'NL':
      return `+31 ${area} ${randomDigits(3)} ${randomDigits(4)}`
    case 'KR':
      return `+82 ${area}-${randomDigits(4)}-${randomDigits(4)}`
    default:
      return `${country.dialCode} ${area} ${randomDigits(3)}-${randomDigits(4)}`
  }
}

function buildPhoneForGeo(countryCode: string, state: string, stateCode: string): string {
  const cc = countryCode.trim().toUpperCase()
  if (cc === 'US') {
    const norm = normalizeUsState(state, stateCode)
    const area = pickOne(norm.areaCodes)
    return `+1 (${area}) ${randomInt(200, 999)}-${randomDigits(4)}`
  }
  if (cc === 'CA') {
    const norm = normalizeCaProvince(state, stateCode)
    const area = pickOne(norm.areaCodes)
    return `+1 (${area}) ${randomInt(200, 999)}-${randomDigits(4)}`
  }
  const preset = COUNTRY_CONFIGS.find((c) => c.code === cc)
  if (preset) {
    return buildPhone(preset, pickOne(preset.cities))
  }
  const dial = COUNTRY_DIAL_CODES[cc] || '+1'
  return `${dial} ${randomInt(20, 99)} ${randomDigits(4)} ${randomDigits(4)}`
}

function pickFakerForCountry(countryCode: string): Faker {
  const cc = countryCode.trim().toUpperCase()
  const preset = COUNTRY_CONFIGS.find((c) => c.code === cc)
  if (preset) return preset.faker
  if (cc === 'AT' || cc === 'CH') return fakerDE
  if (cc === 'BE') return fakerFR
  if (cc === 'NZ') return fakerEN_AU
  if (cc === 'IE') return fakerEN_GB
  return fakerEN_US
}

function buildStreet(country: InternalCountryConfig, city: InternalCityPreset): string {
  const street = pickOne(city.streets)
  const houseNo = randomInt(12, 980)
  if (country.code === 'DE' || country.code === 'NL') {
    return `${street} ${houseNo}`
  }
  if (country.code === 'JP') {
    return `${street} ${randomInt(1, 25)}-${randomInt(1, 18)}`
  }
  return `${houseNo} ${street}`
}

function generateStrongPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnopqrstuvwxyz'
  const nums = '23456789'
  const syms = '@#$%&*!'
  const chars = [
    upper[randomInt(0, upper.length)],
    upper[randomInt(0, upper.length)],
    lower[randomInt(0, lower.length)],
    lower[randomInt(0, lower.length)],
    nums[randomInt(0, nums.length)],
    nums[randomInt(0, nums.length)],
    syms[randomInt(0, syms.length)]
  ]
  const pool = upper + lower + nums
  while (chars.length < 14) {
    chars.push(pool[randomInt(0, pool.length)])
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1)
    const tmp = chars[i]
    chars[i] = chars[j]
    chars[j] = tmp
  }
  return chars.join('')
}

function generateBirthday(): string {
  const year = randomInt(1975, 2002)
  const month = String(randomInt(1, 13)).padStart(2, '0')
  const day = String(randomInt(1, 29)).padStart(2, '0')
  return `${month}/${day}/${year}`
}

function toPublicCountryOption(cfg: InternalCountryConfig): AddressCountryOption {
  return {
    code: cfg.code,
    nameZh: cfg.nameZh,
    nameEn: cfg.nameEn,
    flag: cfg.flag,
    dialCode: cfg.dialCode,
    hasTaxFree: cfg.hasTaxFree,
    cities: cfg.cities.map((c) => ({
      id: c.id,
      city: c.city,
      cityZh: c.cityZh,
      state: c.state,
      stateCode: c.stateCode,
      taxFree: c.taxFree
    }))
  }
}

function sortSaved(list: SavedAddressRecord[]): SavedAddressRecord[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
}

export interface AddressModule {
  listCountries(): AddressCountryOption[]
  generate(payload?: GenerateAddressPayload): AddressProfileData
  generateByIp(payload?: GenerateByIpPayload): Promise<GenerateByIpResult>
  listSaved(): SavedAddressRecord[]
  onSessionsDeleted(ids: string[]): Promise<void>
  registerIpc(): void
}

export function createAddressModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  getActiveWebContents: () => WebContents | null
  proxyPool?: ProxyPoolModule
  proxyBridge?: ProxyBridgeService
  getTargetRunningBrowser?: (preferredSessionId?: string) => RunningBrowserWindowInfo | null
  listRunningBrowsers?: () => RunningBrowserWindowInfo[]
  syncFrontmostBrowsers?: () => Promise<RunningBrowserWindowInfo[]>
  focusRunningBrowser?: (sessionId: string) => Promise<boolean>
}): AddressModule {
  function listCountries(): AddressCountryOption[] {
    return COUNTRY_CONFIGS.map(toPublicCountryOption)
  }

  function generate(payload?: GenerateAddressPayload): AddressProfileData {
    const code = payload?.countryCode ?? 'US'
    const country = COUNTRY_CONFIGS.find((c) => c.code === code) ?? COUNTRY_CONFIGS[0]
    let candidates = country.cities
    if (payload?.cityId) {
      const exact = candidates.find((c) => c.id === payload.cityId)
      if (exact) candidates = [exact]
    } else if (payload?.taxFreeOnly && country.hasTaxFree) {
      const tf = candidates.filter((c) => c.taxFree)
      if (tf.length > 0) candidates = tf
    }
    const city = pickOne(candidates)
    const fk = country.faker
    const sex = randomInt(0, 2) === 0 ? 'male' : 'female'
    const firstName = fk.person.firstName(sex)
    const lastName = fk.person.lastName(sex)
    const fullName =
      country.code === 'JP' || country.code === 'KR' || country.code === 'TW'
        ? `${lastName} ${firstName}`
        : `${firstName} ${lastName}`
    const title = sex === 'male' ? 'Mr.' : pickOne(['Ms.', 'Mrs.'])
    const latinBase = `${fakerEN_US.person.firstName(sex)}.${fakerEN_US.person.lastName(sex)}`
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
    const suffix = randomInt(10, 999)
    const username = `${latinBase.replace(/\./g, '')}${suffix}`.slice(0, 22)
    const email = `${latinBase}${suffix}@example.com`

    const card = pickOne(SANDBOX_TEST_CARDS)
    const expMonth = String(randomInt(1, 13)).padStart(2, '0')
    const expYear = String((new Date().getFullYear() + randomInt(2, 6)) % 100).padStart(2, '0')

    return {
      countryCode: country.code,
      countryName: `${country.nameEn} (${country.nameZh})`,
      fullName,
      firstName,
      lastName,
      gender: sex === 'male' ? 'Male' : 'Female',
      title,
      birthday: generateBirthday(),
      street: buildStreet(country, city),
      city: city.city,
      state: city.state,
      stateCode: city.stateCode,
      postalCode: pickOne(city.postcodes),
      phone: buildPhone(country, city),
      email,
      username,
      password: generateStrongPassword(),
      occupation: fk.person.jobTitle(),
      company: fk.company.name(),
      testCardBrand: card.brand,
      testCardNumber: card.number,
      testCardExpiry: `${expMonth}/${expYear}`,
      testCardCvv: randomDigits(card.cvvLen)
    }
  }

  function buildProfileFromResolvedLocation(loc: {
    countryCode: string
    countryName: string
    street: string
    city: string
    state: string
    stateCode: string
    postalCode: string
  }): AddressProfileData {
    const cc = loc.countryCode.trim().toUpperCase() || 'US'
    const fk = pickFakerForCountry(cc)
    const sex = randomInt(0, 2) === 0 ? 'male' : 'female'
    const firstName = fk.person.firstName(sex)
    const lastName = fk.person.lastName(sex)
    const fullName =
      cc === 'JP' || cc === 'KR' || cc === 'TW'
        ? `${lastName} ${firstName}`
        : `${firstName} ${lastName}`
    const title = sex === 'male' ? 'Mr.' : pickOne(['Ms.', 'Mrs.'])
    const latinBase = `${fakerEN_US.person.firstName(sex)}.${fakerEN_US.person.lastName(sex)}`
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
    const suffix = randomInt(10, 999)
    const username = `${latinBase.replace(/\./g, '')}${suffix}`.slice(0, 22)
    const email = `${latinBase}${suffix}@example.com`

    const card = pickOne(SANDBOX_TEST_CARDS)
    const expMonth = String(randomInt(1, 13)).padStart(2, '0')
    const expYear = String((new Date().getFullYear() + randomInt(2, 6)) % 100).padStart(2, '0')

    return {
      countryCode: cc as AddressCountryCode,
      countryName: loc.countryName,
      fullName,
      firstName,
      lastName,
      gender: sex === 'male' ? 'Male' : 'Female',
      title,
      birthday: generateBirthday(),
      street: loc.street,
      city: loc.city,
      state: loc.state,
      stateCode: loc.stateCode,
      postalCode: loc.postalCode,
      phone: buildPhoneForGeo(cc, loc.state, loc.stateCode),
      email,
      username,
      password: generateStrongPassword(),
      occupation: fk.person.jobTitle(),
      company: fk.company.name(),
      testCardBrand: card.brand,
      testCardNumber: card.number,
      testCardExpiry: `${expMonth}/${expYear}`,
      testCardCvv: randomDigits(card.cvvLen)
    }
  }

  async function generateByIp(payload?: GenerateByIpPayload): Promise<GenerateByIpResult> {
    const manualPostal = (payload?.manualPostalCode ?? '').trim()
    const preferredSid = payload?.preferredSessionId?.trim() || null
    const allRunning = preferredSid
      ? (deps.listRunningBrowsers?.() ?? [])
      : ((await deps.syncFrontmostBrowsers?.().catch(() => null)) ??
          deps.listRunningBrowsers?.() ??
          [])
    const running =
      (preferredSid ? allRunning.find((x) => x.sessionId === preferredSid) : null) ??
      (preferredSid ? deps.getTargetRunningBrowser?.(preferredSid) : null) ??
      allRunning[0] ??
      deps.getTargetRunningBrowser?.() ??
      null
    const targetSessionId = running?.sessionId ?? preferredSid ?? null

    const directFetcher: GeoHttpFetcher = (url, init) =>
      net.fetch(url, { ...(init ?? {}), credentials: 'omit' })

    // 判断目标右侧浏览器的实际网络路由，用于需要走代理的场景
    const prepareRouteForSession = async (): Promise<
      | { ok: false; error: string }
      | { ok: true; routeMode: 'proxy' | 'direct'; proxyFetcher: GeoHttpFetcher | null }
    > => {
      if (running && running.launchedProxyMode === 'direct') {
        return { ok: true, routeMode: 'direct', proxyFetcher: null }
      }
      if (!targetSessionId || !deps.proxyPool || !deps.proxyBridge) {
        return { ok: true, routeMode: 'direct', proxyFetcher: null }
      }
      const { proxy, killSwitchEnabled } = deps.proxyPool.resolveSessionUpstream(targetSessionId)
      if (proxy && proxy.enabled) {
        if (proxy.status === 'offline' && killSwitchEnabled) {
          return {
            ok: false,
            error:
              '当前账号绑定的代理已离线（硬熔断保护），请先在代理池测活或切换可用代理后再按 IP 生成地址'
          }
        }
        await deps.proxyBridge.applyForSession(targetSessionId)
        const targetSes = session.fromPartition(partitionFor(targetSessionId))
        return {
          ok: true,
          routeMode: 'proxy',
          proxyFetcher: (url, init) =>
            targetSes.fetch(url, { ...(init ?? {}), credentials: 'omit' })
        }
      }
      if (killSwitchEnabled) {
        return {
          ok: false,
          error:
            '当前账号未绑定代理且已开启硬熔断保护，请先绑定代理或设为「本地直连·免熔断」后再按 IP 生成地址'
        }
      }
      return { ok: true, routeMode: 'direct', proxyFetcher: null }
    }

    // 公共地图/邮编接口优先走本机网络（不消耗住宅代理流量、避免住宅 IP 被 OSM 限流），失败时再回退账号代理通道
    const makeMapFetcher =
      (fallbackProxyFetcher: GeoHttpFetcher | null): GeoHttpFetcher =>
      async (url, init) => {
        try {
          const res = await directFetcher(url, init)
          if (res.ok) return res
          if (!fallbackProxyFetcher) return res
        } catch (err) {
          if (!fallbackProxyFetcher) throw err
        }
        return fallbackProxyFetcher(url, init)
      }

    try {
      // 模式 B：手动指定邮编生成真实地址（无需重复探测出口 IP）
      if (manualPostal) {
        const cc = (payload?.countryCode || payload?.cachedGeo?.countryCode || 'US')
          .trim()
          .toUpperCase()
        const presetCountry = COUNTRY_CONFIGS.find((c) => c.code === cc)
        const mapFetcher = makeMapFetcher(null)
        const resolved = await lookupRealAddressForPostal({
          mapFetcher,
          countryCode: cc,
          postalCode: manualPostal,
          fallbackStreet: () =>
            presetCountry
              ? buildStreet(presetCountry, pickOne(presetCountry.cities))
              : pickFakerForCountry(cc).location.streetAddress()
        })
        const profile = buildProfileFromResolvedLocation(resolved)
        const syntheticGeo: IpGeoLocationInfo | undefined = payload?.cachedGeo
          ? {
              ...payload.cachedGeo,
              countryCode: resolved.countryCode,
              countryName: resolved.countryName,
              city: resolved.city,
              region: resolved.state,
              regionCode: resolved.stateCode,
              postalCode: resolved.postalCode
            }
          : undefined
        return {
          ok: true,
          profile,
          geo: syntheticGeo,
          source: resolved.source,
          sourceLabel: resolved.sourceLabel,
          note: resolved.note
        }
      }

      // 模式 A：按当前右侧浏览器的真实出口 IP 查邮编 → 生成该邮编下真实街道地址
      let geo: IpGeoLocationInfo | null = null
      let activeProxyFetcher: GeoHttpFetcher | null = null
      const cached = payload?.cachedGeo ?? null
      const canReuseCache =
        Boolean(cached && cached.ip && cached.countryCode) &&
        !payload?.forceRefreshIp &&
        (!targetSessionId || !cached?.sessionId || cached.sessionId === targetSessionId)

      if (canReuseCache && cached) {
        geo = { ...cached }
      } else {
        const route = await prepareRouteForSession()
        if (!route.ok) {
          return { ok: false, error: route.error }
        }
        activeProxyFetcher = route.proxyFetcher
        const ipFetcher =
          route.routeMode === 'proxy' && route.proxyFetcher ? route.proxyFetcher : directFetcher
        const mapFetcher = makeMapFetcher(activeProxyFetcher)
        geo = await probeExitIpGeo({
          ipFetcher,
          mapFetcher,
          routeMode: route.routeMode,
          sessionId: targetSessionId ?? undefined
        })
      }

      const cc = geo.countryCode.trim().toUpperCase() || 'US'
      const presetCountry = COUNTRY_CONFIGS.find((c) => c.code === cc)
      const mapFetcher = makeMapFetcher(activeProxyFetcher)
      const resolved = await lookupRealAddressForPostal({
        mapFetcher,
        countryCode: cc,
        postalCode: geo.postalCode,
        city: geo.city,
        state: geo.region,
        stateCode: geo.regionCode,
        latitude: geo.latitude,
        longitude: geo.longitude,
        fallbackStreet: () =>
          presetCountry
            ? buildStreet(presetCountry, pickOne(presetCountry.cities))
            : pickFakerForCountry(cc).location.streetAddress()
      })

      // 回写经地图核验后更完整的邮编/城市/坐标到 geo
      const mergedGeo: IpGeoLocationInfo = {
        ...geo,
        countryCode: resolved.countryCode,
        countryName: resolved.countryName,
        city: resolved.city || geo.city,
        region: resolved.state || geo.region,
        regionCode: resolved.stateCode || geo.regionCode,
        postalCode: resolved.postalCode || geo.postalCode,
        latitude: resolved.latitude ?? geo.latitude,
        longitude: resolved.longitude ?? geo.longitude,
        note: resolved.note || geo.note
      }
      const profile = buildProfileFromResolvedLocation(resolved)
      return {
        ok: true,
        profile,
        geo: mergedGeo,
        source: resolved.source,
        sourceLabel: resolved.sourceLabel,
        note: mergedGeo.note
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  function listSaved(): SavedAddressRecord[] {
    return sortSaved(deps.storage.getCached().savedAddresses ?? [])
  }

  function broadcastSaved(items: SavedAddressRecord[]): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(ADDRESS_CHANNELS.savedChanged, items)
    }
  }

  async function createSaved(
    payload: CreateSavedAddressPayload
  ): Promise<SavedAddressActionResult> {
    const rawCode = String(payload?.countryCode ?? 'US').trim().toUpperCase() || 'US'
    const country = COUNTRY_CONFIGS.find((c) => c.code === rawCode)
    const fallbackInfo = getCountryInfo(rawCode)
    const countryZh = country?.nameZh ?? fallbackInfo?.zh ?? rawCode
    const countryEn = country?.nameEn ?? fallbackInfo?.en ?? rawCode
    const street = (payload?.street ?? '').trim()
    const city = (payload?.city ?? '').trim()
    const fullName = (payload?.fullName ?? '').trim()
    if (!street && !city && !fullName) {
      return { ok: false, error: '请至少填写姓名、街道或城市中的一项' }
    }

    const now = Date.now()
    const defaultAlias = [countryZh, city || payload?.state || '', fullName]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 48)

    const record: SavedAddressRecord = {
      id: `addr-${now.toString(36)}-${randomBytes(3).toString('hex')}`,
      alias: (payload?.alias ?? '').trim().slice(0, 48) || defaultAlias || '常用地址',
      note: (payload?.note ?? '').trim().slice(0, 120),
      pinned: Boolean(payload?.pinned),
      sessionId:
        typeof payload?.sessionId === 'string' && payload.sessionId.trim()
          ? payload.sessionId.trim()
          : null,
      countryCode: (country?.code ?? rawCode) as AddressCountryCode,
      countryName:
        (payload?.countryName ?? '').trim() ||
        (countryEn !== countryZh ? `${countryEn} (${countryZh})` : countryEn),
      fullName: fullName.slice(0, 80),
      firstName: (payload?.firstName ?? '').trim().slice(0, 40),
      lastName: (payload?.lastName ?? '').trim().slice(0, 40),
      gender: payload?.gender === 'Female' ? 'Female' : 'Male',
      title: (payload?.title ?? 'Mr.').trim().slice(0, 16),
      birthday: (payload?.birthday ?? '').trim().slice(0, 24),
      street: street.slice(0, 160),
      city: city.slice(0, 80),
      state: (payload?.state ?? '').trim().slice(0, 80),
      stateCode: (payload?.stateCode ?? '').trim().slice(0, 16),
      postalCode: (payload?.postalCode ?? '').trim().slice(0, 24),
      phone: (payload?.phone ?? '').trim().slice(0, 40),
      email: (payload?.email ?? '').trim().slice(0, 120),
      username: (payload?.username ?? '').trim().slice(0, 48),
      password: (payload?.password ?? '').trim().slice(0, 64),
      occupation: (payload?.occupation ?? '').trim().slice(0, 80),
      company: (payload?.company ?? '').trim().slice(0, 80),
      testCardBrand: (payload?.testCardBrand ?? '').trim().slice(0, 40),
      testCardNumber: (payload?.testCardNumber ?? '').trim().slice(0, 32),
      testCardExpiry: (payload?.testCardExpiry ?? '').trim().slice(0, 16),
      testCardCvv: (payload?.testCardCvv ?? '').trim().slice(0, 8),
      createdAt: now,
      updatedAt: now
    }

    const items = await deps.storage.mutate((db) => {
      db.savedAddresses = Array.isArray(db.savedAddresses) ? db.savedAddresses : []
      db.savedAddresses.unshift(record)
      return sortSaved(db.savedAddresses)
    })
    broadcastSaved(items)
    return { ok: true, item: record, items }
  }

  async function updateSaved(
    payload: UpdateSavedAddressPayload
  ): Promise<SavedAddressActionResult> {
    if (!payload?.id) return { ok: false, error: '缺少常用地址 ID' }
    let found = false
    const items = await deps.storage.mutate((db) => {
      db.savedAddresses = Array.isArray(db.savedAddresses) ? db.savedAddresses : []
      const target = db.savedAddresses.find((x) => x.id === payload.id)
      if (!target) return sortSaved(db.savedAddresses)
      found = true
      const strFields: Array<keyof SavedAddressRecord> = [
        'alias',
        'note',
        'countryName',
        'fullName',
        'firstName',
        'lastName',
        'title',
        'birthday',
        'street',
        'city',
        'state',
        'stateCode',
        'postalCode',
        'phone',
        'email',
        'username',
        'password',
        'occupation',
        'company',
        'testCardBrand',
        'testCardNumber',
        'testCardExpiry',
        'testCardCvv'
      ]
      for (const key of strFields) {
        const val = payload[key]
        if (typeof val === 'string') {
          ;(target as unknown as Record<string, unknown>)[key] = val.trim().slice(0, 160)
        }
      }
      if (payload.countryCode) {
        const upCode = String(payload.countryCode).trim().toUpperCase()
        const foundCountry = COUNTRY_CONFIGS.find((c) => c.code === upCode)
        if (foundCountry) {
          target.countryCode = foundCountry.code
          target.countryName = `${foundCountry.nameEn} (${foundCountry.nameZh})`
        } else if (upCode) {
          const info = getCountryInfo(upCode)
          target.countryCode = upCode as AddressCountryCode
          target.countryName = info && info.en !== info.zh ? `${info.en} (${info.zh})` : upCode
        }
      }
      if (payload.gender === 'Male' || payload.gender === 'Female') {
        target.gender = payload.gender
      }
      if (typeof payload.pinned === 'boolean') {
        target.pinned = payload.pinned
      }
      if (payload.sessionId !== undefined) {
        target.sessionId =
          typeof payload.sessionId === 'string' && payload.sessionId.trim()
            ? payload.sessionId.trim()
            : null
      }
      target.updatedAt = Date.now()
      return sortSaved(db.savedAddresses)
    })

    if (!found) return { ok: false, error: '未找到对应常用地址' }
    broadcastSaved(items)
    return { ok: true, item: items.find((x) => x.id === payload.id), items }
  }

  async function deleteSaved(id: string): Promise<SavedAddressActionResult> {
    if (!id) return { ok: false, error: '缺少常用地址 ID' }
    const items = await deps.storage.mutate((db) => {
      db.savedAddresses = (db.savedAddresses ?? []).filter((x) => x.id !== id)
      return sortSaved(db.savedAddresses)
    })
    broadcastSaved(items)
    return { ok: true, items }
  }

  async function fillText(
    text: string,
    preferredSessionId?: string | null,
    fieldHint?: FillAddressFieldHint
  ): Promise<FillAddressFieldResult> {
    const clean = typeof text === 'string' ? text : ''
    if (!clean) return { ok: false, error: '内容为空' }
    clipboard.writeText(clean)

    const all =
      (await deps.syncFrontmostBrowsers?.().catch(() => null)) ?? deps.listRunningBrowsers?.() ?? []
    const ordered: RunningBrowserWindowInfo[] = []
    const seen = new Set<string>()
    const explicitSid = preferredSessionId?.trim() || null
    if (explicitSid) {
      const hit =
        all.find((x) => x.sessionId === explicitSid) ??
        deps.getTargetRunningBrowser?.(explicitSid) ??
        null
      if (hit) {
        seen.add(hit.sessionId)
        ordered.push(hit)
      }
    }
    // 当未指定目标窗口（或指定窗口未运行）时，只取当前最靠前可见的那个运行窗口，绝不跨窗误填到别的账号
    if (ordered.length === 0) {
      const top = all[0] ?? deps.getTargetRunningBrowser?.() ?? null
      if (top) ordered.push(top)
    }

    if (ordered.length > 0) {
      let lastReason: string | undefined
      for (const running of ordered) {
        const res = await fillIntoCdpBrowser(
          running.cdpPort,
          clean,
          'text',
          async () => {
            await deps.focusRunningBrowser?.(running.sessionId)
          },
          fieldHint
        )
        if (res.inserted) {
          return { ok: true, inserted: true }
        }
        lastReason = res.reason
      }
      return { ok: true, inserted: false, reason: lastReason || 'no-target' }
    }

    const wc = deps.getActiveWebContents()
    if (!wc || wc.isDestroyed()) {
      return { ok: true, inserted: false, reason: 'no-running-browser' }
    }
    const res = await fillIntoWebContents(wc, deps.getMainWindow(), clean, 'text', fieldHint)
    return { ok: true, inserted: res.inserted, reason: res.reason }
  }

  async function onSessionsDeleted(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const removedSet = new Set(ids)
    let touched = false
    const items = await deps.storage.mutate((db) => {
      db.savedAddresses = Array.isArray(db.savedAddresses) ? db.savedAddresses : []
      for (const item of db.savedAddresses) {
        if (item.sessionId && removedSet.has(item.sessionId)) {
          item.sessionId = null
          item.updatedAt = Date.now()
          touched = true
        }
      }
      return sortSaved(db.savedAddresses)
    })
    if (touched) broadcastSaved(items)
  }

  function registerIpc(): void {
    ipcMain.handle(ADDRESS_CHANNELS.listCountries, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return listCountries()
    })
    ipcMain.handle(ADDRESS_CHANNELS.generate, (e, payload?: GenerateAddressPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return generate(payload)
    })
    ipcMain.handle(ADDRESS_CHANNELS.generateByIp, (e, payload?: GenerateByIpPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return generateByIp(payload)
    })
    ipcMain.handle(ADDRESS_CHANNELS.listSaved, async (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      await deps.storage.load()
      return listSaved()
    })
    ipcMain.handle(ADDRESS_CHANNELS.createSaved, (e, payload: CreateSavedAddressPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return createSaved(payload)
    })
    ipcMain.handle(ADDRESS_CHANNELS.updateSaved, (e, payload: UpdateSavedAddressPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return updateSaved(payload)
    })
    ipcMain.handle(ADDRESS_CHANNELS.deleteSaved, (e, id: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return deleteSaved(id)
    })
    ipcMain.handle(
      ADDRESS_CHANNELS.fillText,
      (
        e,
        text: string,
        preferredSessionId?: string | null,
        fieldHint?: FillAddressFieldHint
      ) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return fillText(text, preferredSessionId, fieldHint)
      }
    )
  }

  return {
    listCountries,
    generate,
    generateByIp,
    listSaved,
    onSessionsDeleted,
    registerIpc
  }
}
