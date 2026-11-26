/**
 * 端到端验证 shim：用真实 Trae 登录态跑一次 OpenAI 兼容的流式对话。
 *
 * 这个脚本不经过 DSH，只 import 插件的 `lib/`，所以它验证的是
 * 「凭据读取 → 上游请求 → SSE 翻译」这条线本身。
 *
 * 用法：node test/e2e-shim.mjs [prompt]
 */
import { TRAE_VARIANTS, readCachedModelMap, readTraeCredential } from '../lib/credential.js'
import { TraeCatalog, combineCatalogs, mergeCachedCatalog, normalizeCatalog } from '../lib/catalog.js'
import { TraeUpstreamClient } from '../lib/client.js'
import { createTraeShim } from '../lib/shim.js'

const prompt = process.argv[2] ?? '用一句中文回答：1+1 等于几？'
const variant = TRAE_VARIANTS[0]
const read = readTraeCredential(variant, undefined)
if (read.error !== undefined) {
  console.error(`no credential: ${read.error}`)
  process.exit(1)
}
console.log(`signed in as ${read.credential.userName} (${read.credential.userId}) region=${read.credential.region}`)
console.log(`token expires at ${read.credential.expiredAt}`)

const catalog = new TraeCatalog()
const client = new TraeUpstreamClient({ variant, logger: console })
const changed = await catalog.refresh({
  fromCache: async () => {
    const cached = mergeCachedCatalog(await readCachedModelMap(read.appDataDir))
    let live = []
    try {
      live = normalizeCatalog(await client.fetchModelList(read.credential, read.machineId))
    } catch {
      // 接口拿不到不影响缓存那份。
    }
    return combineCatalogs(cached, live)
  },
  fromApi: async () => normalizeCatalog(await client.fetchModelList(read.credential, read.machineId)),
}, { force: true })
console.log(`catalog source=${catalog.source} changed=${changed} error=${catalog.error ?? '-'}`)
for (const model of catalog.current()) console.log(`  - ${model.id}  ${model.name}  ctx=${model.contextWindow}  reasoning=${model.reasoning}`)

const shim = createTraeShim({
  resolveCredentials: async () => read,
  client,
  models: () => catalog.current(),
  logger: console,
})
await shim.ready
console.log(`shim listening at ${shim.baseUrl()}`)

// chat 通道（服务端 llm_raw_chat 清单）的模型才是能直接对话的那批；
// agent 通道的模型受账号 agent 配额限制，单独测。
const chatModel = catalog.current().find((entry) => entry.channel === 'chat' && entry.id === 'deepseek-V3-0324')
  ?? catalog.current().find((entry) => entry.channel === 'chat')
const agentModel = catalog.current().find((entry) => entry.channel === 'agent')
if (chatModel === undefined) {
  console.error('catalog has no chat-channel model')
  process.exit(1)
}
const modelId = chatModel.id
console.log(`\nusing chat model: ${modelId}`)

async function post(body) {
  const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return response
}

// 1. 纯文本流式
console.log('\n--- stream text ---')
const streamed = await post({ model: modelId, stream: true, messages: [{ role: 'user', content: prompt }] })
console.log('status', streamed.status, streamed.headers.get('content-type'))
let raw = ''
for await (const chunk of streamed.body) raw += new TextDecoder().decode(chunk)
const frames = raw.split('\n\n').filter((frame) => frame.startsWith('data: '))
let text = ''
let sawDone = false
let lastFrame
for (const frame of frames) {
  const payload = frame.slice(6)
  if (payload === '[DONE]') {
    sawDone = true
    continue
  }
  const json = JSON.parse(payload)
  lastFrame = json
  const delta = json.choices?.[0]?.delta
  if (typeof delta?.content === 'string') text += delta.content
}
console.log('frames', frames.length, 'sawDone', sawDone)
console.log('text:', JSON.stringify(text))
console.log('usage:', JSON.stringify(lastFrame?.usage))
console.log('finish_reason:', lastFrame?.choices?.[0]?.finish_reason)

// 2. 非流式
console.log('\n--- non-stream text ---')
const plain = await post({ model: modelId, stream: false, messages: [{ role: 'user', content: prompt }] })
const plainBody = await plain.json()
console.log('status', plain.status)
console.log('content:', JSON.stringify(plainBody.choices?.[0]?.message?.content))
console.log('usage:', JSON.stringify(plainBody.usage))

// 3. 工具调用（提示词协议）
console.log('\n--- stream tool call ---')
const tools = [{
  type: 'function',
  function: {
    name: 'list_files',
    description: 'List files under a directory',
    parameters: { type: 'object', properties: { dir: { type: 'string', description: 'Directory' } }, required: ['dir'] },
  },
}]
const withTools = await post({
  model: modelId,
  stream: true,
  tools,
  messages: [
    { role: 'system', content: 'You are a coding agent. Use tools to inspect the workspace.' },
    { role: 'user', content: 'List the files in the project root.' },
  ],
})
let toolRaw = ''
for await (const chunk of withTools.body) toolRaw += new TextDecoder().decode(chunk)
const toolCalls = []
for (const frame of toolRaw.split('\n\n').filter((f) => f.startsWith('data: '))) {
  const payload = frame.slice(6)
  if (payload === '[DONE]') continue
  const json = JSON.parse(payload)
  const calls = json.choices?.[0]?.delta?.tool_calls
  if (Array.isArray(calls)) toolCalls.push(...calls)
}
console.log('tool_calls:', JSON.stringify(toolCalls, null, 2))

// 4. 未知模型
console.log('\n--- unknown model ---')
const unknown = await post({ model: 'no-such-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })
console.log('status', unknown.status, JSON.stringify(await unknown.json()))

// 5. 无 Bearer
console.log('\n--- missing bearer ---')
const noAuth = await fetch(`${shim.baseUrl()}/v1/models`)
console.log('status', noAuth.status)

// 6. 模型列表
const list = await fetch(`${shim.baseUrl()}/v1/models`, { headers: { Authorization: `Bearer ${shim.token()}` } })
const listBody = await list.json()
console.log('\n/v1/models status', list.status, 'count', listBody.data?.length)

// 7. pi-ai 形状的请求：它会额外带 stream_options / tools / max_tokens，shim 必须照收
console.log('\n--- pi-ai-shaped request ---')
const piShaped = await post({
  model: modelId,
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: 512,
  tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
  messages: [
    { role: 'system', content: 'You are a coding agent.' },
    { role: 'user', content: [{ type: 'text', text: 'Read package.json.' }] },
  ],
})
let piRaw = ''
for await (const chunk of piShaped.body) piRaw += new TextDecoder().decode(chunk)
const piCalls = []
let piText = ''
let piUsage
for (const frame of piRaw.split('\n\n').filter((f) => f.startsWith('data: '))) {
  const payload = frame.slice(6)
  if (payload === '[DONE]') continue
  const json = JSON.parse(payload)
  const delta = json.choices?.[0]?.delta
  if (typeof delta?.content === 'string') piText += delta.content
  if (Array.isArray(delta?.tool_calls)) piCalls.push(...delta.tool_calls)
  if (json.usage) piUsage = json.usage
}
console.log('status', piShaped.status)
console.log('text:', JSON.stringify(piText.slice(0, 160)))
console.log('tool_calls:', JSON.stringify(piCalls).slice(0, 300))
console.log('usage:', JSON.stringify(piUsage))

await shim.close()
console.log('\nshim closed')
