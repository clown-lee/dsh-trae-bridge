/**
 * 本地回环 shim：对 DSH 暴露 OpenAI Chat Completions，对上游说 Trae 的协议。
 *
 * 为什么不直接用 pi-ai 的 `openai-completions` 打 Trae：Trae 的 `/api/ide/v1/chat`
 * 不是 OpenAI 形状（要 `chat_history` + `user_input` + `intent_name`），也不支持
 * 原生工具调用与 `max_tokens`。中间这一层把差异吸收掉，pi-ai 那边就能把它当成
 * 一个普通的 OpenAI 兼容网关。
 *
 * 安全：只监听 127.0.0.1，校验 Host/Origin 都是回环，并要求每次请求带本次进程
 * 生成的随机 Bearer；令牌本身只留在 Host 端，不进浏览器、不进日志。
 *
 * @module dsh-trae-bridge/shim
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { buildTraeBody, extractToolCalls, ToolCallScanner } from './translate.js'

/** 请求体上限：DSH 的会话可能带很长的上下文，但不要无上限读。 */
const BODY_LIMIT = 64 * 1024 * 1024

/** 回环主机集合。 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** `Host` 头是否只指向回环（防 DNS rebinding）。 */
function hostIsLoopback(host) {
  if (typeof host !== 'string' || host === '') return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return LOOPBACK.has(name.toLowerCase())
}

/** `Origin` 头（若存在）是否指向回环。 */
function originIsLoopback(origin) {
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return LOOPBACK.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** 写一个 OpenAI 形状的错误体。 */
function writeError(res, status, type, message) {
  const body = JSON.stringify({ error: { message, type, code: type } })
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

/** 读满请求体。 */
async function readBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > BODY_LIMIT) throw new Error('request body exceeds the shim limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 一次请求里用来写 SSE 的小助手。 */
function createWriter(res) {
  return {
    event(payload) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    },
    done() {
      res.write('data: [DONE]\n\n')
      res.end()
    },
  }
}

/**
 * 建 shim。
 * @param options.resolveCredentials - 解析当前凭据与设备指纹；未登录时抛错。
 * @param options.client - Trae 上游客户端。
 * @param options.models - 返回当前模型列表的函数。
 * @param options.logger - 可选日志。
 */
export function createTraeShim(options) {
  const { resolveCredentials, client, models, logger } = options
  const secret = randomBytes(32).toString('base64url')

  /** 常量时间比较 Bearer。 */
  function bearerOk(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = Buffer.from(match[1])
    const expected = Buffer.from(secret)
    if (presented.length !== expected.length) return false
    return timingSafeEqual(presented, expected)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      logger?.warn?.('dsh-trae-bridge: shim request failed', error)
      if (!res.headersSent) writeError(res, 500, 'internal_error', String(error))
      else res.end()
    })
  })

  const ready = new Promise((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(0, '127.0.0.1')

  /** 监听端口确定后的回环地址。 */
  function baseUrl() {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('trae shim has no listening address')
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req, res) {
    if (!hostIsLoopback(req.headers.host)) {
      writeError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
      return
    }
    if (!originIsLoopback(req.headers.origin)) {
      writeError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
      return
    }
    if (!bearerOk(req)) {
      writeError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
      return
    }
    const url = req.url ?? '/'
    if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
      return
    }
    if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
      const body = JSON.stringify({
        object: 'list',
        data: models().map((model) => ({ id: model.id, object: 'model', created: 0, owned_by: 'trae' })),
      })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
      return
    }
    if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
      await chatCompletions(req, res)
      return
    }
    writeError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
  }

  async function chatCompletions(req, res) {
    let request
    try {
      request = JSON.parse(await readBody(req))
    } catch (error) {
      writeError(res, 400, 'invalid_request_error', `request body is not valid JSON: ${String(error)}`)
      return
    }
    const model = typeof request?.model === 'string' ? request.model : ''
    if (model === '') {
      writeError(res, 400, 'invalid_request_error', 'model is required')
      return
    }
    if (!Array.isArray(request?.messages)) {
      writeError(res, 400, 'invalid_request_error', 'messages must be an array')
      return
    }
    const entry = models().find((candidate) => candidate.id === model)
    if (entry === undefined) {
      writeError(res, 400, 'model_not_found', `this Trae account does not offer model "${model}"`)
      return
    }

    let credentials
    try {
      credentials = await resolveCredentials()
    } catch (error) {
      writeError(res, 401, 'not_signed_in', error instanceof Error ? error.message : String(error))
      return
    }

    const body = buildTraeBody({ messages: request.messages, model, tools: request.tools })
    const controller = new AbortController()
    req.on('close', () => controller.abort())
    // 缓存里的新模型（`chat_v3` / `solo_agent` 场景）只有 agent 通道认识；
    // 走 chat 通道会得到 `model is unknown`，所以按目录里记的通道分流。
    const result = entry.channel === 'agent'
      ? await client.chatAgent(credentials.credential, credentials.machineId, body, controller.signal)
      : await client.chat(credentials.credential, credentials.machineId, body, controller.signal)
    if (!result.ok) {
      // 402 是「额度用尽」，宿主不会重试；其余状态码按上游语义透传。
      const type = result.status === 402 ? 'insufficient_quota' : 'upstream_error'
      writeError(res, result.status ?? 502, type, result.message)
      return
    }

    const responseId = `chatcmpl_${randomBytes(9).toString('base64url')}`
    const created = Math.floor(Date.now() / 1000)
    const stream = request.stream === true
    const outputs = []
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    let finishReason = 'stop'

    const scanner = new ToolCallScanner()
    let emittedCalls = 0
    const state = { textStarted: false }

    const writer = stream
      ? createWriter(res)
      : undefined
    if (writer !== undefined) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }

    /** 把扫描出来的一段正文或工具调用发出去。 */
    const flush = (piece) => {
      if (piece.calls.length > 0) {
        for (const call of piece.calls) {
          const index = emittedCalls
          emittedCalls += 1
          outputs.push({ call })
          if (writer === undefined) continue
          writer.event({
            id: responseId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                }],
              },
              finish_reason: null,
            }],
          })
        }
        finishReason = 'tool_calls'
      }
      if (piece.text !== '') {
        outputs.push({ text: piece.text })
        if (writer === undefined) return
        if (!state.textStarted) {
          state.textStarted = true
          writer.event({
            id: responseId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          })
        }
        writer.event({
          id: responseId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { content: piece.text }, finish_reason: null }],
        })
      }
    }

    /** 把一段思考内容的增量发出去。 */
    const flushReasoning = (delta) => {
      if (delta === '') return
      if (writer === undefined) return
      writer.event({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }],
      })
    }

    for (const event of result.events) {
      if (event.name !== 'output') continue
      const data = event.data
      if (data === null || typeof data !== 'object') continue
      if (typeof data.reasoning_content === 'string' && data.reasoning_content !== '') flushReasoning(data.reasoning_content)
      if (typeof data.response === 'string' && data.response !== '') flush(scanner.push(data.response))
    }
    const tail = scanner.flush()
    if (tail.text !== '' || tail.calls.length > 0) flush(tail)

    for (const event of result.events) {
      if (event.name !== 'token_usage' || event.data === null || typeof event.data !== 'object') continue
      const { prompt_tokens, completion_tokens, total_tokens } = event.data
      if (Number.isFinite(prompt_tokens)) usage.prompt_tokens = prompt_tokens
      if (Number.isFinite(completion_tokens)) usage.completion_tokens = completion_tokens
      if (Number.isFinite(total_tokens)) usage.total_tokens = total_tokens
    }
    for (const event of result.events) {
      if (event.name !== 'done' || event.data === null || typeof event.data !== 'object') continue
      const reason = event.data.finish_reason
      if (typeof reason === 'string' && reason !== '' && finishReason === 'stop') finishReason = reason
    }

    if (writer !== undefined) {
      writer.event({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage,
      })
      writer.done()
      return
    }

    // 非流式：把片段按顺序拼回去。
    let text = ''
    const calls = []
    for (const piece of outputs) {
      if (piece.text !== undefined) text += piece.text
      else if (piece.call !== undefined) calls.push(piece.call)
    }
    const message = { role: 'assistant', content: text }
    if (calls.length > 0) {
      message.tool_calls = calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }))
    }
    const payload = JSON.stringify({
      id: responseId,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage,
    })
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
  }

  return {
    ready,
    baseUrl,
    token: () => secret,
    close: () => new Promise((resolve, reject) => {
      server.close(() => resolve())
      server.closeAllConnections()
      server.once('error', reject)
    }),
  }
}
