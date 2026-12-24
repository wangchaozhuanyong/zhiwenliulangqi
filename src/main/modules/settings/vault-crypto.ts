// 跨机加密备份包（.cdvault）加解密与格式校验引擎（纯 Node crypto，零 Electron 依赖）
// 加密方案：scrypt (N=16384, r=8, p=1, keyLen=32) + AES-256-GCM + 12B 随机 IV + 固定域隔离 AAD。
// 用途：解决 safeStorage 绑定本机钥匙串/DPAPI 导致换电脑或 Mac↔Windows 无法迁移代理密码、2FA、银行卡与 Telegram Token 的运维痛点。

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import type {
  AccountMeta,
  CloudDockSettings,
  CollectorConfig,
  ExchangeRatesSnapshot,
  ProxyRecord,
  SavedAddressRecord,
  TelegramNotifyConfig,
  TwoFaRecord
} from '../../../shared/modules'
import type { StoredSession, StoredWorkspace } from '../../../shared/sessions'

export const VAULT_MAGIC = 'CLOUDDOCK_VAULT' as const
export const VAULT_ENVELOPE_VERSION = 1 as const
export const VAULT_PAYLOAD_SCHEMA_VERSION = 1 as const
export const VAULT_MIN_PASSPHRASE_LENGTH = 6

const VAULT_AAD = Buffer.from(`${VAULT_MAGIC}:v${VAULT_ENVELOPE_VERSION}`, 'utf8')
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 32 } as const

export interface PortableProxyItem extends ProxyRecord {
  passwordPlain: string
}

export interface PortableTwoFaItem extends TwoFaRecord {
  secretPlain: string
}

export interface PortableTelegramConfig
  extends Omit<TelegramNotifyConfig, 'hasBotToken' | 'botTokenPreview'> {
  botTokenPlain: string
  customProxyUrlPlain: string
}

export type PortableSessionItem = Pick<
  StoredSession,
  'id' | 'name' | 'note' | 'workspaceId' | 'lastUrl' | 'tabs' | 'activeTabIndex' | 'proxy'
>

export interface VaultPayloadV1 {
  schemaVersion: typeof VAULT_PAYLOAD_SCHEMA_VERSION
  exportedAt: number
  sourcePlatform: string
  appVersion: string
  settings: CloudDockSettings
  workspaces: StoredWorkspace[]
  sessions: PortableSessionItem[]
  accountMeta: Record<string, AccountMeta>
  proxies: PortableProxyItem[]
  twoFaEntries: PortableTwoFaItem[]
  savedAddresses: SavedAddressRecord[]
  exchangeRates: ExchangeRatesSnapshot
  collectorConfig: CollectorConfig
  telegramConfig: PortableTelegramConfig
}

export interface VaultEnvelope {
  magic: typeof VAULT_MAGIC
  version: typeof VAULT_ENVELOPE_VERSION
  kdf: 'scrypt'
  kdfParams: { N: number; r: number; p: number; keyLen: number }
  cipher: 'aes-256-gcm'
  salt: string
  iv: string
  authTag: string
  ciphertext: string
  createdAt: number
  sourcePlatform: string
  appVersion: string
}

export function validateVaultPassphrase(passphrase: string): string | null {
  if (typeof passphrase !== 'string' || passphrase.length < VAULT_MIN_PASSPHRASE_LENGTH) {
    return `主密码长度至少需要 ${VAULT_MIN_PASSPHRASE_LENGTH} 位`
  }
  if (passphrase.length > 256) {
    return '主密码长度不能超过 256 位'
  }
  return null
}

function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number; keyLen: number }
): Buffer {
  const { N, r, p, keyLen } = params
  if (
    !Number.isInteger(N) ||
    N < 16384 ||
    N > 131072 ||
    (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > 16 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 8 ||
    keyLen !== 32
  ) {
    throw new Error('备份包密钥派生参数无效或不受支持')
  }
  return scryptSync(passphrase, salt, keyLen, { N, r, p, maxmem: 128 * 1024 * 1024 })
}

export function encryptVaultPayload(payload: VaultPayloadV1, passphrase: string): string {
  const err = validateVaultPassphrase(passphrase)
  if (err) throw new Error(err)

  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = deriveKey(passphrase, salt, SCRYPT_PARAMS)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')

  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(VAULT_AAD)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()

  // 用完即抹除派生密钥内存
  key.fill(0)

  const envelope: VaultEnvelope = {
    magic: VAULT_MAGIC,
    version: VAULT_ENVELOPE_VERSION,
    kdf: 'scrypt',
    kdfParams: { ...SCRYPT_PARAMS },
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    createdAt: payload.exportedAt,
    sourcePlatform: payload.sourcePlatform,
    appVersion: payload.appVersion
  }

  return JSON.stringify(envelope, null, 2)
}

export function decryptVaultPayload(
  rawText: string,
  passphrase: string
): { envelope: VaultEnvelope; payload: VaultPayloadV1 } {
  const passErr = validateVaultPassphrase(passphrase)
  if (passErr) throw new Error(passErr)

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('备份文件格式损坏，无法解析为 .cdvault 文件')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('不是有效的 .cdvault 加密备份文件')
  }

  const env = parsed as Partial<VaultEnvelope>
  if (env.magic !== VAULT_MAGIC || env.version !== VAULT_ENVELOPE_VERSION) {
    throw new Error('备份文件标识或版本不受支持，请确认选择了正确的 .cdvault 文件')
  }
  if (env.kdf !== 'scrypt' || env.cipher !== 'aes-256-gcm' || !env.kdfParams) {
    throw new Error('备份文件加密算法参数无效')
  }
  if (
    typeof env.salt !== 'string' ||
    typeof env.iv !== 'string' ||
    typeof env.authTag !== 'string' ||
    typeof env.ciphertext !== 'string'
  ) {
    throw new Error('备份文件密文字段不完整')
  }

  const salt = Buffer.from(env.salt, 'base64')
  const iv = Buffer.from(env.iv, 'base64')
  const authTag = Buffer.from(env.authTag, 'base64')
  const ciphertext = Buffer.from(env.ciphertext, 'base64')

  if (salt.length < 16 || iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
    throw new Error('备份文件加密头长度异常，文件可能已损坏')
  }

  const key = deriveKey(passphrase, salt, env.kdfParams)
  let plainBuf: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(VAULT_AAD)
    decipher.setAuthTag(authTag)
    plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error('主密码错误或备份文件已被篡改/损坏，无法解密')
  } finally {
    key.fill(0)
  }

  let payload: unknown
  try {
    payload = JSON.parse(plainBuf.toString('utf8'))
  } catch {
    throw new Error('解密后的数据结构异常')
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    (payload as Partial<VaultPayloadV1>).schemaVersion !== VAULT_PAYLOAD_SCHEMA_VERSION
  ) {
    throw new Error('备份包内部数据版本不受支持')
  }

  return {
    envelope: env as VaultEnvelope,
    payload: payload as VaultPayloadV1
  }
}
