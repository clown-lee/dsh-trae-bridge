/**
 * 把 DSH 的 OpenAI 兼容请求翻译成 Trae 的会话请求，再把 Trae 的事件流翻译回去。
 *
 * 这个模块是纯函数，不碰网络，方便单独验证协议判断。
 *
 * 两个必须记住的上游事实：
 * 1. Trae 的 `chat_history` 只认 `user` / `assistant`，`system` 会被丢弃 ——
 *    所以系统提示词要并进首条用户消息。
 * 2. Trae 没有原生工具调用，传 `tools` 只会拿到自然语言。所以工具清单要写成
 *    提示词里的调用协议，模型输出 `<tool_call>{...}</tool_call>`，再在这里切回
 *    OpenAI 的 `tool_calls`。
 *
 * @module dsh-trae-bridge/translate
 */

import { randomUUID } from 'node:crypto'

/** 工具调用块的起止标记，模型被明确要求只输出这一种形式。 */
const TOOL_CALL_OPEN = '<tool_call>'
const TOOL_CALL_CLOSE = '</tool_call>'

/** 把一条消息的内容拉平成纯文本；图片按占位符处理（Trae 的 raw chat 不吃图）。 */
export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image_url' || block.type === 'image') parts.push('[Image omitted: this route accepts text only]')
  }
  return parts.join('\n')
}

/** 把 OpenAI 形状的工具定义渲染成提示词里的一段协议说明。 */
export function renderToolPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const lines = [
    '# Tool calling',
    '',
    'You can call tools. To call one, emit exactly this block and nothing else around it:',
    `${TOOL_CALL_OPEN}{"name": "<tool_name>", "arguments": {<json object>}}${TOOL_CALL_CLOSE}`,
    '',
    'Rules:',
    '- Emit raw markup exactly as shown. Never wrap it in a code fence and never explain the call in prose.',
    '- Put every argument in the "arguments" field as a JSON object, not as a JSON string.',
    '- You may emit several blocks in a row when several calls are needed.',
    '- A user message starting with "[Tool Result]" is the output of the call you just made: continue from it directly instead of calling the same tool again.',
    '- Do not invent file contents, command output, or tool results.',
    '',
    'Available tools:',
  ]
  for (const tool of tools) {
    const fn = tool?.function ?? tool
    if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string') continue
    const description = typeof fn.description === 'string' ? fn.description.replace(/\s+/g, ' ').trim() : ''
    lines.push(`- ${fn.name}: ${description}`)
    const parameters = fn.parameters
    if (parameters !== null && typeof parameters === 'object' && parameters.properties !== null && typeof parameters.properties === 'object') {
      const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
      for (const [name, schema] of Object.entries(parameters.properties)) {
        const type = typeof schema?.type === 'string' ? schema.type : 'any'
        const flags = required.has(name) ? ', required' : ''
        const detail = typeof schema?.description === 'string' ? `: ${schema.description.replace(/\s+/g, ' ').trim()}` : ''
        lines.push(`  - ${name} (${type}${flags})${detail}`)
      }
    }
  }
  return lines.join('\n')
}

/** 把一条 assistant 消息里的 tool_calls 还原成模型能读的标记文本。 */
function renderAssistantToolCalls(calls) {
  if (!Array.isArray(calls)) return ''
  const blocks = []
  for (const call of calls) {
    const name = call?.function?.name
    if (typeof name !== 'string' || name === '') continue
    const raw = call.function.arguments
    let parsed = {}
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = { input: raw }
      }
    } else if (raw !== null && typeof raw === 'object') {
      parsed = raw
    }
    blocks.push(`${TOOL_CALL_OPEN}${JSON.stringify({ name, arguments: parsed })}${TOOL_CALL_CLOSE}`)
  }
  return blocks.join('\n')
}

/**
 * 把 OpenAI 的 messages 转成 Trae 的 `{ chatHistory, userInput }`。
 *
 * 规整规则：所有 system 段并成一段文字，插到首条 user 消息之前（上游不认
 * system 角色，只能这样保留指令）；`tool` 角色并成 `user` 的 `[Tool Result]`
 * 段；相邻同类消息合并，保证 user/assistant 交替。
 * @param messages - OpenAI 形状的消息数组。
 * @param tools - OpenAI 形状的工具定义。
 */
export function toTraeConversation(messages, tools) {
  const systemParts = []
  const flattened = []
  const push = (role, text) => {
    if (text === '') return
    const last = flattened[flattened.length - 1]
    if (last !== undefined && last.role === role) last.text = `${last.text}\n\n${text}`
    else flattened.push({ role, text })
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system' || role === 'developer') {
      const text = contentToText(message.content).trim()
      if (text !== '') systemParts.push(text)
      continue
    }
    if (role === 'assistant') {
      const text = contentToText(message.content)
      const calls = renderAssistantToolCalls(message.tool_calls)
      push('assistant', [text.trim(), calls].filter((part) => part !== '').join('\n\n'))
      continue
    }
    if (role === 'tool') {
      const label = typeof message.name === 'string' && message.name !== '' ? message.name : 'tool'
      push('user', `[Tool Result: ${label}]\n${contentToText(message.content)}`)
      continue
    }
    push('user', contentToText(message.content))
  }

  const toolPrompt = renderToolPrompt(tools)
  const header = [systemParts.join('\n\n'), toolPrompt].filter((part) => part !== '').join('\n\n\n')
  if (header !== '') {
    const firstUser = flattened.find((entry) => entry.role === 'user')
    if (firstUser === undefined) flattened.unshift({ role: 'user', text: header })
    else firstUser.text = `${header}\n\n---\n\n${firstUser.text}`
  }

  // 最后一条必须是 user：Trae 的 user_input 就是这一条。
  const last = flattened[flattened.length - 1]
  if (last === undefined) return { chatHistory: [], userInput: '' }
  const chatHistory = flattened.slice(0, -1)
  let userInput = ''
  if (last.role === 'user') userInput = last.text
  else chatHistory.push(last)
  return { chatHistory, userInput }
}

/** 组装一个 Trae 会话请求体。 */
export function buildTraeBody({ messages, model, tools, now }) {
  const { chatHistory, userInput } = toTraeConversation(messages, tools)
  const turnCount = chatHistory.filter((entry) => entry.role === 'user').length
  // 每轮都换新 id：服务端会按 session_id 做上下文粘连，复用会把两段对话接在一起。
  const sessionId = randomUUID()
  return {
    chat_history: chatHistory.map((entry) => ({
      role: entry.role,
      content: entry.text,
      status: 'success',
      locale: 'zh-cn',
    })),
    context_resolvers: [],
    conversation_id: sessionId,
    current_turn: turnCount,
    generate_suggested_questions: false,
    intent_name: 'general_qa_intent',
    is_preset: true,
    last_llm_response_info: {},
    model_name: model,
    multi_media: [],
    provider: '',
    session_id: sessionId,
    user_input: userInput,
    valid_turns: chatHistory.map((_, index) => index),
    variables: JSON.stringify({ locale: 'zh-cn', current_time: formatTraeTime(now ?? new Date()) }),
  }
}

/** Trae 的 `variables.current_time` 形状：`YYYYMMDD HH:mm:ss Weekday`。 */
function formatTraeTime(date) {
  const pad = (value) => String(value).padStart(2, '0')
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${weekdays[date.getDay()]}`
}

/**
 * 解析一个工具块内部的内容，容忍围栏、尾随逗号与 arguments 被写成字符串。
 * @returns `{ id, name, arguments }`，无法解析时 undefined。
 */
function parseCallPayload(inner) {
  let body = inner.trim()
  body = body.replace(/^```[a-zA-Z]*\s*/, '').replace(/```$/, '').trim()
  const open = body.indexOf('{')
  const close = body.lastIndexOf('}')
  if (open < 0 || close <= open) return undefined
  let json = body.slice(open, close + 1)
  let payload
  try {
    payload = JSON.parse(json)
  } catch {
    try {
      payload = JSON.parse(json.replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return undefined
    }
  }
  const name = typeof payload?.name === 'string' ? payload.name : typeof payload?.tool === 'string' ? payload.tool : ''
  if (name === '') return undefined
  let args = payload.arguments ?? payload.args ?? payload.parameters ?? {}
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      args = { input: args }
    }
  }
  if (args === null || typeof args !== 'object') args = { input: args }
  return { id: `call_${randomUUID().slice(0, 8)}`, name, arguments: JSON.stringify(args) }
}

/** 去掉因为切走工具块而留下的多余空行与围栏残片。 */
function tidyText(text) {
  return text.replace(/```[a-zA-Z]*\s*```/g, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 从完整文本里切出工具调用（非流式路径）。
 * @param text - 模型的完整输出。
 * @returns `{ text, calls }`，`calls` 是 `[{ id, name, arguments }]`。
 */
export function extractToolCalls(text) {
  const calls = []
  let rest = typeof text === 'string' ? text : ''
  for (let guard = 0; guard < 64; guard += 1) {
    const open = rest.indexOf(TOOL_CALL_OPEN)
    if (open < 0) break
    const close = rest.indexOf(TOOL_CALL_CLOSE, open + TOOL_CALL_OPEN.length)
    const inner = close < 0 ? rest.slice(open + TOOL_CALL_OPEN.length) : rest.slice(open + TOOL_CALL_OPEN.length, close)
    const parsed = parseCallPayload(inner)
    if (parsed !== undefined) calls.push(parsed)
    rest = close < 0 ? rest.slice(0, open) : rest.slice(0, open) + rest.slice(close + TOOL_CALL_CLOSE.length)
  }
  return { text: tidyText(rest), calls }
}

/** `buffer` 结尾有多长的部分是 `marker` 的真前缀。 */
function tailPrefixLength(buffer, marker) {
  const limit = Math.min(buffer.length, marker.length - 1)
  for (let length = limit; length > 0; length -= 1) {
    if (buffer.endsWith(marker.slice(0, length))) return length
  }
  return 0
}

/**
 * 流式输出时把正文与工具块分流的增量扫描器。
 *
 * 上游逐 token 吐字，`<tool_call>` 标记本身也会被拆到多个 chunk 里，所以不能
 * 每块单独判断：只要尾巴可能是标记的前缀就先不发，等下一块到齐再决定。
 */
export class ToolCallScanner {
  /** 可能是 `TOOL_CALL_OPEN` 前缀的尾巴。 */
  #pending = ''
  /** 工具块内部已收到的内容。 */
  #callBuffer = ''
  /** 是否正处在工具块内部。 */
  #inCall = false

  /**
   * 喂一段增量文本。
   * @param chunk - 上游本次吐出的文本。
   * @returns `{ text, calls }`：`text` 可以立刻发出的正文，`calls` 是本次已经
   *          完整闭合的工具调用。
   */
  push(chunk) {
    const calls = []
    let text = ''
    let buffer = this.#pending + chunk
    this.#pending = ''
    for (;;) {
      if (this.#inCall) {
        this.#callBuffer += buffer
        buffer = ''
        const close = this.#callBuffer.indexOf(TOOL_CALL_CLOSE)
        if (close < 0) return { text, calls }
        const inner = this.#callBuffer.slice(0, close)
        const parsed = parseCallPayload(inner)
        if (parsed !== undefined) calls.push(parsed)
        buffer = this.#callBuffer.slice(close + TOOL_CALL_CLOSE.length)
        this.#callBuffer = ''
        this.#inCall = false
        continue
      }
      const open = buffer.indexOf(TOOL_CALL_OPEN)
      if (open >= 0) {
        text += buffer.slice(0, open)
        buffer = buffer.slice(open + TOOL_CALL_OPEN.length)
        this.#inCall = true
        continue
      }
      const keep = tailPrefixLength(buffer, TOOL_CALL_OPEN)
      if (keep > 0) {
        text += buffer.slice(0, buffer.length - keep)
        this.#pending = buffer.slice(buffer.length - keep)
      } else {
        text += buffer
      }
      return { text, calls }
    }
  }

  /** 流结束时把残留的尾巴与未闭合的工具块都吐出来。 */
  flush() {
    const calls = []
    if (this.#inCall) {
      const parsed = parseCallPayload(this.#callBuffer)
      if (parsed !== undefined) calls.push(parsed)
      this.#callBuffer = ''
      this.#inCall = false
      return { text: '', calls }
    }
    const text = this.#pending
    this.#pending = ''
    return { text, calls }
  }
}
