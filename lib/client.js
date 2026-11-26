/**
 * Trae 上游对话客户端。
 *
 * 端点：`POST {base}/api/ide/v1/chat`，`Accept: text/event-stream`。
 *
 * 请求体是 Trae IDE 自己的会话形状（不是 OpenAI 形状）：
 * ```
 * { chat_history: [{role, content, status, locale}...],
 *   conversation_id, session_id, current_turn, valid_turns,
 *   model_name, user_input, intent_name: 'general_qa_intent',
 *   is_preset: true, multi_media: [], provider: '',
 *   generate_suggested_questions: false, last_llm_response_info,
 *   context_resolvers: [], variables }
 * ```
 * 实测要点（2026-11，Trae CN 3.x）：
 * - `intent_name` 必须给，缺了会报 `intent  not found`；
 * - `chat_history` 里的 `role: 'system'` 会被忽略，系统提示词只能拼进
 *   `user_input` / `user` 消息，因此本插件把 system 段落合进首条 user 消息；
 * - 上游**不支持**原生 `tools`：传了也只会得到自然语言回答，所以工具调用
 *   由 shim 用 `<tool_call>` 文本协议模拟；
 * - 流里的事件：`progress_notice`、`prompt`、`metadata`、`output`、
 *   `token_usage`、`done`、`error`。
 *
 * @module dsh-trae-bridge/client
 */

import { randomUUID } from 'node:crypto'

/** 上游把「这个账号没有该模型」报成这个 code。 */
const MODEL_NOT_AVAILABLE = 3003

/** agent 通道的配额耗尽 code。 */
const AGENT_QUOTA_EXCEEDED = 5003

/**
 * 组装 Trae 需要的请求头。
 *
 * 除了 `Authorization: Cloud-IDE-JWT` 还带 `X-Cloudide-Token`：
 * 两个都实测可用，但不同网关版本会挑其中一个校验。
 * @param variant - 目标发行版。
 * @param credential - 本机读到的登录态。
 * @param machineId - App 自己写入的安装标识。
 */
export function buildHeaders(variant, credential, machineId) {
  const deviceId = machineId.length > 32 ? machineId.slice(0, 32) : machineId
  return {
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    'X-Cloudide-Token': credential.token,
    'x-uid': credential.userId,
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-device-id': deviceId,
    'x-machine-id': machineId,
    'x-request-id': randomUUID(),
    'x-ide-version': variant.ideVersion,
    'x-ide-version-code': variant.ideVersionCode,
    'x-device-type': 'windows',
    'x-os-version': 'Windows 10',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }
}

/** Trae 上游客户端：一个变体一个实例。 */
export class TraeUpstreamClient {
  #variant
  #logger

  constructor(options) {
    this.#variant = options.variant
    this.#logger = options.logger
  }

  /** 该变体的 API 根地址。 */
  get baseUrl() {
    return this.#variant.baseUrl
  }

  /**
   * 拉一次模型目录。
   * @returns 上游的 `model_configs` 数组。
   */
  async fetchModelList(credential, machineId, signal) {
    const response = await fetch(`${this.#variant.baseUrl}/api/ide/v1/model_list?type=llm_raw_chat`, {
      method: 'GET',
      headers: buildHeaders(this.#variant, credential, machineId),
      ...signal === undefined ? {} : { signal },
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`model list request failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`)
    }
    const body = await response.json()
    if (Array.isArray(body?.model_configs)) return body.model_configs
    throw new Error('model list response carried no model_configs')
  }

  /**
   * 发一轮对话并流式读取。
   *
   * 不在这里解析成 DSH 协议：返回原始 SSE 事件序列，由 shim 负责翻译，
   * 这样「Trae 的形状」与「OpenAI 的形状」不会混在一起。
   * @param credential - 登录态。
   * @param machineId - 安装标识。
   * @param body - 已经组装好的 Trae 请求体。
   * @param signal - 取消信号。
   * @returns `{ ok: true, events }` 或 `{ ok: false, status, message, code }`。
   */
  async chat(credential, machineId, body, signal) {
    return this.#sse(credential, machineId, '/api/ide/v1/chat', body, signal)
  }

  /**
   * 走 agent 通道发一轮对话。
   *
   * 缓存里那批新模型（`chat_v3` / `solo_agent` 场景，例如 DeepSeek-V4.1-Flash、
   * GLM-5.4）只有这条通道认识：`/api/ide/v1/chat` 对它们一律回 `model is unknown`。
   * 事件名与 chat 通道相同（`output` / `token_usage` / `done` / `error`），
   * 所以解析逻辑共用。
   *
   * 该通道有独立配额：实测新账号/额度用尽时会回 `5003 your agent running quota
   * limit is exceeded`，此时是账号限制而非协议错误，插件如实转述。
   */
  async chatAgent(credential, machineId, body, signal) {
    return this.#sse(credential, machineId, '/api/ide/v1/agents/runs', body, signal)
  }

  /**
   * 发一次 SSE 请求并收集事件。
   * @param credential - 登录态。
   * @param machineId - 安装标识。
   * @param path - 上游路径。
   * @param body - 请求体。
   * @param signal - 取消信号。
   * @returns `{ ok: true, events }` 或 `{ ok: false, status, message, code }`。
   */
  async #sse(credential, machineId, path, body, signal) {
    const response = await fetch(`${this.#variant.baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(this.#variant, credential, machineId),
      body: JSON.stringify(body),
      ...signal === undefined ? {} : { signal },
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return {
        ok: false,
        status: response.status,
        message: `trae chat request failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 300)}`}`,
      }
    }
    if (response.body === null) {
      return { ok: false, status: 502, message: 'trae chat response carried no body' }
    }
    const events = []
    const decoder = new TextDecoder()
    let buffer = ''
    let sawErrorEvent
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
        const event = parseEvent(raw)
        if (event === undefined) continue
        if (event.name === 'error') sawErrorEvent = event
        events.push(event)
      }
    }
    if (sawErrorEvent !== undefined) {
      const failure = describeErrorEvent(sawErrorEvent)
      if (failure !== undefined) {
        this.#logger?.debug?.(`dsh-trae-bridge: upstream error event for model ${body.model_name}: ${failure.message}`)
        return { ok: false, status: failure.status, message: failure.message, code: failure.code }
      }
    }
    return { ok: true, events }
  }
}

/**
 * 解析一条 SSE 帧。
 *
 * Trae 的帧既有 `event: name\ndata: {...}`，也有 `id:1\nevent:error\ndata:{...}`
 * 这种不带空格的写法，所以按行扫描而不是正则切。
 * @param raw - 一帧的原文。
 */
function parseEvent(raw) {
  let name = 'message'
  const dataLines = []
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return undefined
  const text = dataLines.join('\n')
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { name, data }
}

/**
 * 把一条 `error` 事件翻译成 HTTP 语义。
 *
 * - `3003`：模型名不存在，或该账号套餐不包含这个模型 —— 给 400，重试没有意义。
 * - `5003`：agent 通道的**账号配额**耗尽 —— 给 402 而不是 429。429 在宿主看来
 *   是可重试的软限流，会被重试策略连打多次，把上游打成真限流（实测过）；
 *   402 被归类为永久性的「额度用尽」，只报一次。
 * - `4023`：上游内部错误 —— 给 502，让重试层有机会重试。
 * @param event - 解析好的 error 事件。
 */
function describeErrorEvent(event) {
  const data = event.data
  if (data === null || typeof data !== 'object') return { status: 502, message: String(data).slice(0, 300) }
  const code = Number(data.code)
  const message = typeof data.message === 'string' && data.message !== '' ? data.message : 'trae upstream error'
  if (code === MODEL_NOT_AVAILABLE) return { status: 400, code, message }
  if (code === 4001) return { status: 400, code, message }
  if (code === AGENT_QUOTA_EXCEEDED) return { status: 402, code, message }
  if (code === 4023) return { status: 502, code, message }
  return { status: 502, code: Number.isFinite(code) ? code : undefined, message }
}
