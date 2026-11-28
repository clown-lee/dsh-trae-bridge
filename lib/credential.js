/**
 * Trae 桌面端的本机登录态读取。
 *
 * Trae CN / TRAE SOLO CN 把凭据写进 `%APPDATA%\<app>\User\globalStorage\storage.json`
 * 的 `iCubeAuthInfo://icube.cloudide` 键里，值是一个 "tc" 前缀的加密串；
 * 国际版则直接存明文 JSON。两种都要能读。
 *
 * 解密结构（AES 型）：
 *   [6B header "tc" 05 10 00 00][32B random][N ciphertext]
 *   key = sha512(sha512(random) + (SALT_A ^ SALT_B))[0..16]
 *   iv  = 同一次摘要的 [16..32]
 *   明文 = [64B sha512 校验][JSON]
 *
 * @module dsh-trae-bridge/credential
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 从 Trae 前端 JS 里取出的四段固定盐。 */
const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])

const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])

const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
])

const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
])

/** 逐字节异或两段等长盐。 */
function xorSalt(a, b) {
  const out = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i]
  return out
}

/** 解开一个 "tc" 加密值，返回明文字符串。 */
function decryptValue(base64Value) {
  const buf = Buffer.from(base64Value, 'base64')
  if (buf.length < 70) throw new Error('trae credential payload is too short')
  const header = buf.subarray(0, 6)
  const privateMode = header[0] === 18 && header[1] === 57
  const aesMode = header[0] === 0x74 && header[1] === 0x63
  if (!privateMode && !aesMode) throw new Error(`unknown trae credential header ${header.toString('hex')}`)
  const random = buf.subarray(6, 38)
  const cipher = buf.subarray(38)
  const salt = privateMode ? xorSalt(SALT_C, SALT_D) : xorSalt(SALT_A, SALT_B)
  const inner = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([inner, Buffer.from(salt)])).digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const plain = Buffer.concat([decipher.update(cipher), decipher.final()])
  const stored = plain.subarray(0, 64)
  const body = plain.subarray(64)
  const computed = createHash('sha512').update(body).digest()
  if (!stored.equals(computed)) throw new Error('trae credential hash check failed')
  return body.toString('utf8')
}

/** 一个 Trae 发行版（国内 / 国际）在本机的落点。 */
export const TRAE_VARIANTS = [
  {
    id: 'cn',
    displayName: 'Trae CN',
    appDirName: 'Trae CN',
    baseUrl: 'https://trae-api-cn.mchost.guru',
    ideVersion: '3.3.67',
    ideVersionCode: '20260401',
  },
  {
    id: 'intl',
    displayName: 'Trae',
    appDirName: 'Trae',
    baseUrl: 'https://a0ai-api-sg.byteintlapi.com',
    ideVersion: '3.3.67',
    ideVersionCode: '20260401',
  },
]

/** 该发行版默认的 userData 目录。 */
function defaultAppDataDir(variant) {
  const appData = process.env.APPDATA ?? process.env.HOME
  if (appData === undefined || appData === '') return undefined
  return join(appData, variant.appDirName)
}

/** 读一个文件并返回 UTF-8 文本，失败时返回 undefined。 */
function readText(path) {
  try {
    if (!existsSync(path)) return undefined
    if (!statSync(path).isFile()) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 从 storage.json 里取出云 IDE 登录态。
 *
 * 明文（国际版）与加密（国内版）都在这里收敛成同一个结构，调用方不关心版本。
 * @returns 归一化后的凭据对象，或 undefined。
 */
export function parseTraeStorage(storageText) {
  let storage
  try {
    storage = JSON.parse(storageText)
  } catch {
    return undefined
  }
  const raw = storage['iCubeAuthInfo://icube.cloudide']
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  let auth
  try {
    auth = raw.trimStart().startsWith('{') ? JSON.parse(raw) : JSON.parse(decryptValue(raw))
  } catch {
    return undefined
  }
  if (typeof auth?.token !== 'string' || auth.token.length === 0) return undefined
  const account = auth.account ?? {}
  return {
    token: auth.token,
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
    expiredAt: typeof auth.expiredAt === 'string' ? auth.expiredAt : '',
    userId: String(auth.userId ?? auth.uidFusionInfo?.businessUid ?? ''),
    host: typeof auth.host === 'string' ? auth.host : '',
    userName: typeof account.username === 'string' ? account.username : '',
    region: typeof auth.userRegion?.region === 'string' ? auth.userRegion.region : '',
  }
}

/**
 * 组装一次 Trae 请求所需的全部本机事实。
 *
 * `machineId` 是 Trae 自己的安装标识；服务端会用 `x-device-id` 与它做绑定校验，
 * 所以必须沿用 App 写入的那一个，而不能自行生成。
 * @param variant - 目标发行版。
 * @param appDataDir - 显式指定的 userData 目录，留空则取 App 默认位置。
 * @returns 凭据、设备指纹，以及诊断用的缺口说明。
 */
export function readTraeCredential(variant, appDataDir) {
  const dir = appDataDir === undefined || appDataDir === '' ? defaultAppDataDir(variant) : appDataDir
  if (dir === undefined) return { error: `cannot locate ${variant.displayName} userData directory` }
  const storagePath = join(dir, 'User', 'globalStorage', 'storage.json')
  const storageText = readText(storagePath)
  if (storageText === undefined) return { error: `no ${variant.displayName} sign-in: ${storagePath} is missing` }
  const credential = parseTraeStorage(storageText)
  if (credential === undefined) {
    return { error: `no ${variant.displayName} sign-in in ${storagePath}; open the app and sign in once` }
  }
  const machineId = (readText(join(dir, 'machineid')) ?? '').trim()
  if (machineId === '') return { error: `${variant.displayName} machine id is missing: ${join(dir, 'machineid')}` }
  // 设备 ID 藏在 storage.json 的一个键名里：`iCubeAuthInfo://icube-dc:<digits>`。
  // 它由客户端的设备注册服务（iCubeDeviceRegisterMainService.guaranteedDeviceId）写入，
  // 和 machineid（安装标识）不是一回事 —— 签到接口只认这个。
  const deviceMatch = /"iCubeAuthInfo:\/\/icube-dc:(\d+)"/.exec(storageText)
  const deviceId = deviceMatch === null ? '' : deviceMatch[1]
  return { credential, machineId, deviceId, appDataDir: dir, storagePath }
}

/**
 * 从 Trae 自己的 `state.vscdb` 里读出模型目录。
 *
 * App 的模型选择器渲染的是这份缓存（键名形如 `<uid>_AI.agent.model.model_list_map`），
 * 它比服务端 `model_list` 接口给的 5 个基础模型完整得多 —— 实测同一账号在这里有
 * 20+ 个（GLM-5.4、DeepSeek-V4.1-Flash、Kimi-K3.1-Pro 等）。
 *
 * 用 `node:sqlite` 只读打开；数据库被 App 独占时可能打不开，所以调用方要有退路。
 * 同名的 `:` 与 `_` 两个键都试，取 `chat_v3`/`solo_agent` 更全的那份。
 * @param appDataDir - Trae userData 目录。
 * @returns 解析好的 `model_list_map` 对象。
 */
export async function readCachedModelMap(appDataDir) {
  const dbPath = join(appDataDir, 'User', 'globalStorage', 'state.vscdb')
  if (!existsSync(dbPath)) throw new Error(`no Trae state database at ${dbPath}`)
  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new Error('node:sqlite is unavailable in this runtime')
  }
  const DatabaseSync = sqlite.DatabaseSync
  if (typeof DatabaseSync !== 'function') throw new Error('node:sqlite exposes no DatabaseSync')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT key, value FROM ItemTable WHERE key LIKE ?').all('%AI.agent.model.model_list_map')
    let best
    let bestCount = 0
    for (const row of rows) {
      let text = row.value
      if (text instanceof Uint8Array) text = Buffer.from(text).toString('utf8')
      if (typeof text !== 'string') continue
      let map
      try {
        map = JSON.parse(text)
      } catch {
        continue
      }
      const count = Object.values(map ?? {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0)
      if (count > bestCount) {
        best = map
        bestCount = count
      }
    }
    if (best === undefined) throw new Error('no model_list_map entry in the Trae state database')
    return best
  } finally {
    try {
      db.close()
    } catch {
      // 关闭失败不影响已经读到的数据。
    }
  }
}

