/**
 * Trae 每日签到（领 credits）。
 *
 * Trae CN 桌面端自己会在一段时间里弹「签到」，背后就是这两个接口：
 *
 * ```text
 *   POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/status  → { enable, checked_in, credits, extra_credits }
 *   POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim   → { code: 0, data: { ... } } 或 { code: 9074, message }
 * ```
 *
 * 注意它**不在**聊天用的 `trae-api-cn.mchost.guru` 上：同一个路径打到那边是 404，
 * 所以这里单独维护一个 origin，而不是复用 `variant.baseUrl`。
 *
 * `code: 9074` 是活动限流（「当前参与用户太多」），不是协议错误 —— 服务端就是这么
 * 回的，客户端也只是把 `message` 显示给用户，所以调用方应当当作「稍后重试」而不是
 * 「失败」，更不要立刻连打。
 *
 * @module dsh-trae-bridge/checkin
 */

/** 签到这个活动接口所在的 origin。 */
export const CHECKIN_ORIGIN = 'https://api.trae.cn'

/** 客户端上报的版本号，签到头里的 `x-app-version` 用它。 */
export const TRAE_APP_VERSION = '3.4.24'

const STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
const CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'

/** 活动太火爆时服务端返回的业务码。 */
export const CHECKIN_BUSY_CODE = 9074

/**
 * 北京时间的日期键，例如 `20261126`。
 *
 * 签到按北京日切换，而不是本机时区 —— 用户机器可能不在东八区。
 * @param nowMs - 毫秒时间戳。
 */
export function beijingDayKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

/** 距离下一个北京日 0 点还有多少毫秒（再加一点余量，避免卡在边界上）。 */
export function msUntilNextBeijingMidnight(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000)
  const next = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1, 0, 0, 5)
  return Math.max(1000, next - 8 * 3600 * 1000 - nowMs)
}

/** 一个有限数；不是数就当没有。 */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 签到请求的头，照抄客户端 `_requestCheckinCredits`。
 *
 * 客户端那边只有三件事：`Content-Type`、`Authorization`，以及
 * `_applyUgDeviceHeaders()` 补的 `x-device-id` / `x-device-brand` / `x-device-type` /
 * `x-os-version` / `x-app-version`。
 *
 * **`x-device-id` 必须是设备注册服务给的 `guaranteedDeviceId`（一串纯数字，
 * 例如 `1026302000020282`），不是 `machineid` 文件里的十六进制安装标识。**
 * 用 machineid 的头部顶替时服务端一律回 `code:9074`（「当前参与用户太多」）——
 * 那个错误码看起来像名额风控，实际上是在拒绝未注册的设备身份。
 */
function checkinHeaders(credential, deviceId, machineId, appVersion) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    'x-app-version': appVersion,
  }
  const id = deviceId !== '' ? deviceId : machineId.slice(0, 32)
  if (id !== '') headers['x-device-id'] = id
  return headers
}

/**
 * 发一次 POST，返回 `{status, body, text}`。
 *
 * body 必须是 `{"req_source":N}` —— 官方客户端 `mb()` 里写死了这条：
 * `data: i==="POST" ? {req_source:u} : void 0`，`u = isLite ? 2 : 1`。
 * 实测发 `{}` 也能过，但既然服务端拿它做来源区分，就别自作主张省掉。
 */
async function postJson(url, headers, signal, reqSource = 1) {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ req_source: reqSource }),
    ...signal === undefined ? {} : { signal },
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  return { status: response.status, body, text }
}

/**
 * 把 status 响应归一化成界面能用的形状。
 *
 * 实测响应（未签到时）：
 * `{"checked_in":false,"code":0,"credits":100,"did_checked_in":false,"enable":true,"extra_credits":100,"message":"success"}`
 * @param body - 响应 JSON。
 */
export function normalizeCheckinStatus(body) {
  const data = body && typeof body === 'object' ? body : {}
  return {
    enable: data.enable === true,
    checkedIn: data.checked_in === true,
    didCheckedIn: data.did_checked_in === true,
    credits: finiteOrNull(data.credits),
    extraCredits: finiteOrNull(data.extra_credits),
    code: finiteOrNull(data.code),
    message: typeof data.message === 'string' ? data.message : '',
  }
}

/**
 * 查今天的签到状态。
 * @param params.credential - 登录凭据。
 * @param params.deviceId - 设备注册服务给的 `guaranteedDeviceId`（关键）。
 * @param params.machineId - 安装标识，仅在缺 `deviceId` 时兜底。
 * @param params.appVersion - 上报的 `x-app-version`。
 * @param params.signal - 可选中止信号。
 */
export async function fetchCheckinStatus({ credential, deviceId = '', machineId = '', appVersion = TRAE_APP_VERSION, signal, reqSource }) {
  const { status, body, text } = await postJson(
    `${CHECKIN_ORIGIN}${STATUS_PATH}`,
    checkinHeaders(credential, deviceId, machineId, appVersion),
    signal,
    reqSource,
  )
  if (status < 200 || status >= 300) {
    throw new Error(`checkin status ${status}: ${text.slice(0, 200)}`)
  }
  return normalizeCheckinStatus(body)
}

/**
 * 领取今天的签到奖励。
 *
 * 返回 `{ok, busy, code, message, raw}`：`busy` 表示活动限流（9074），调用方应当
 * 过一会儿再试，而不是把它当失败打日志刷屏。
 * @param params.credential - 登录凭据。
 * @param params.deviceId - 设备注册服务给的 `guaranteedDeviceId`（关键）。
 * @param params.machineId - 安装标识，仅在缺 `deviceId` 时兜底。
 * @param params.appVersion - 上报的 `x-app-version`。
 * @param params.signal - 可选中止信号。
 */
export async function claimCheckin({ credential, deviceId = '', machineId = '', appVersion = TRAE_APP_VERSION, signal, reqSource }) {
  const { status, body, text } = await postJson(
    `${CHECKIN_ORIGIN}${CLAIM_PATH}`,
    checkinHeaders(credential, deviceId, machineId, appVersion),
    signal,
    reqSource,
  )
  if (status < 200 || status >= 300) {
    throw new Error(`checkin claim ${status}: ${text.slice(0, 200)}`)
  }
  const raw = body && typeof body === 'object' ? body : {}
  const code = finiteOrNull(raw.code)
  const message = typeof raw.message === 'string' ? raw.message : ''
  return {
    ok: code === 0,
    busy: code === CHECKIN_BUSY_CODE,
    code,
    message,
    raw,
  }
}
