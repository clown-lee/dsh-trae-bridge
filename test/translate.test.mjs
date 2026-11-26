import assert from 'node:assert/strict'
import { ToolCallScanner, buildTraeBody, extractToolCalls, renderToolPrompt, toTraeConversation } from '../lib/translate.js'

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.error(`  FAIL ${name}`)
    console.error(error)
    process.exitCode = 1
  }
}

console.log('translate:')

check('system goes into the first user message', () => {
  const { chatHistory, userInput } = toTraeConversation([
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'hi' },
  ])
  assert.equal(chatHistory.length, 0)
  assert.equal(userInput, 'SYS\n\n---\n\nhi')
})

check('tool role becomes a [Tool Result] user turn', () => {
  const { chatHistory, userInput } = toTraeConversation([
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'list files' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{"dir":"."}' } }] },
    { role: 'tool', name: 'list_files', content: '["a.txt"]' },
  ])
  assert.equal(userInput, '[Tool Result: list_files]\n["a.txt"]')
  assert.equal(chatHistory[0].role, 'user')
  assert.match(chatHistory[0].text, /^SYS\n\n---\n\nlist files$/)
  assert.equal(chatHistory[1].role, 'assistant')
  assert.match(chatHistory[1].text, /<tool_call>.*list_files.*<\/tool_call>/)
})

check('tool prompt lists schema fields', () => {
  const text = renderToolPrompt([{
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Where' } }, required: ['path'] },
    },
  }])
  assert.match(text, /read_file: Read a file\./)
  assert.match(text, /path \(string, required\): Where/)
  assert.match(text, /<tool_call>/)
})

check('buildTraeBody stamps ids and variables', () => {
  const body = buildTraeBody({
    messages: [{ role: 'user', content: 'hi' }],
    model: 'deepseek-V3-0324',
    now: new Date(2026, 10, 25, 14, 5, 6),
  })
  assert.equal(body.model_name, 'deepseek-V3-0324')
  assert.equal(body.intent_name, 'general_qa_intent')
  assert.equal(body.user_input, 'hi')
  assert.equal(body.current_turn, 0)
  assert.deepEqual(body.valid_turns, [])
  assert.ok(body.session_id.length > 10)
  assert.equal(JSON.parse(body.variables).current_time, '20261125 14:05:06 Wednesday')
})

check('extractToolCalls pulls out one call', () => {
  const result = extractToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</tool_call>')
  assert.equal(result.text, '')
  assert.equal(result.calls.length, 1)
  assert.equal(result.calls[0].name, 'read_file')
  assert.deepEqual(JSON.parse(result.calls[0].arguments), { path: 'a.js' })
})

check('extractToolCalls tolerates fences and prose', () => {
  const result = extractToolCalls('Let me check.\n```\n<tool_call>{"name":"list_files","arguments":{"dir":"."}}</tool_call>\n```')
  assert.equal(result.calls.length, 1)
  assert.equal(result.calls[0].name, 'list_files')
})

check('extractToolCalls handles arguments as a JSON string', () => {
  const result = extractToolCalls('<tool_call>{"name":"x","arguments":"{\\"a\\":1}"}</tool_call>')
  assert.deepEqual(JSON.parse(result.calls[0].arguments), { a: 1 })
})

check('scanner streams text before a marker', () => {
  const scanner = new ToolCallScanner()
  const first = scanner.push('hello ')
  assert.equal(first.text, 'hello ')
  assert.equal(first.calls.length, 0)
})

check('scanner holds back a partial marker', () => {
  const scanner = new ToolCallScanner()
  const first = scanner.push('hello <tool_c')
  assert.equal(first.text, 'hello ')
  const second = scanner.push('all>{"name":"a","arguments":{}}</tool_call>')
  assert.equal(second.text, '')
  assert.equal(second.calls.length, 1)
  assert.equal(second.calls[0].name, 'a')
})

check('scanner handles a marker split across three chunks', () => {
  const scanner = new ToolCallScanner()
  const out = [
    scanner.push('ab<tool'),
    scanner.push('_call>{"name":"b","arg'),
    scanner.push('uments":{"x":2}}</tool_call>cd'),
  ]
  assert.equal(out[0].text, 'ab')
  assert.equal(out[0].calls.length, 0)
  assert.equal(out[1].calls.length, 0)
  assert.equal(out[2].calls.length, 1)
  assert.equal(out[2].calls[0].name, 'b')
  assert.equal(out[2].text, 'cd')
})

check('scanner emits two calls in one stream', () => {
  const scanner = new ToolCallScanner()
  const out = scanner.push(
    '<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>',
  )
  assert.equal(out.calls.length, 2)
  assert.deepEqual(out.calls.map((call) => call.name), ['a', 'b'])
})

check('scanner flush returns an unterminated call', () => {
  const scanner = new ToolCallScanner()
  const out = scanner.push('<tool_call>{"name":"a","arguments":{}}')
  assert.equal(out.calls.length, 0)
  const tail = scanner.flush()
  assert.equal(tail.calls.length, 1)
})

check('scanner treats lone "<" as text', () => {
  const scanner = new ToolCallScanner()
  assert.equal(scanner.push('a < b').text, 'a < b')
  assert.equal(scanner.flush().text, '')
})

console.log(`\n${passed} checks passed`)
