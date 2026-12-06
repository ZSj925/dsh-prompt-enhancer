#!/usr/bin/env node
/**
 * Host-half harness for dsh-prompt-enhancer/lib/index.js.
 *
 * Loads the Host module with a fake Cordis context and a fake `webServer`,
 * then drives every route through a stub request/response pair. The model call
 * is stubbed at `ctx.get('llm')`, so no provider is contacted.
 *
 * usage: node test/host-harness.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const module_ = await import(pathToFileURL(path.join(pluginDir, 'lib', 'index.js')).href)

assert.equal(module_.name, 'prompt-enhancer')
assert.deepEqual(module_.inject, ['webServer'])
assert.equal(typeof module_.apply, 'function')

// -------------------------------------------------------------- fake server
function makeRequest({ method = 'GET', body, headers = {} } = {}) {
  const listeners = {}
  return {
    method,
    headers,
    on(event, listener) {
      listeners[event] = listener
      if (event === 'end') {
        queueMicrotask(() => {
          if (body !== undefined) listeners.data?.(Buffer.from(body, 'utf8'))
          listeners.end?.()
        })
      }
    },
    destroy() {},
  }
}

function makeResponse() {
  const response = {
    status: 0,
    headers: {},
    payload: undefined,
    headersSent: false,
    destroyed: false,
    setHeader(name, value) {
      this.headers[name] = value
    },
    writeHead(status, headers) {
      this.status = status
      Object.assign(this.headers, headers)
      this.headersSent = true
    },
    end(text) {
      this.payload = text === undefined ? undefined : JSON.parse(text)
    },
    destroy() {
      this.destroyed = true
    },
  }
  return response
}

async function call(route, options) {
  const response = makeResponse()
  route.handler(makeRequest(options), response)
  for (let i = 0; i < 60; i += 1) {
    if (response.payload !== undefined || response.destroyed) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return response
}

// ---------------------------------------------------------------- fake host
function chunkStream(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

function makeLlm({ text = 'enhanced prompt', finish = { kind: 'stop' }, throwOnPrepare, throwOnStream } = {}) {
  const calls = []
  return {
    calls,
    async prepareCall(config, signal) {
      if (throwOnPrepare !== undefined) throw throwOnPrepare
      calls.push({ config, signal })
      return {
        config,
        stream(options) {
          if (throwOnStream !== undefined) throw throwOnStream
          calls[calls.length - 1].options = options
          return chunkStream([
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: finish },
          ])
        },
      }
    },
  }
}

function makeCtx({ llm, defaults, sessions } = {}) {
  const routes = []
  const provided = {}
  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return defaults
      if (name === 'sessions') return sessions
      return undefined
    },
    provide(name, value) {
      provided[name] = value
      return () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const at = routes.indexOf(route)
          if (at >= 0) routes.splice(at, 1)
        }
      },
    },
    effect(fn) {
      return fn()
    },
  }
  return { ctx, routes, provided }
}

const results = []
async function caseRun(name, fn) {
  try {
    await fn()
    results.push(`ok   ${name}`)
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`)
    process.exitCode = 1
  }
}

// ------------------------------------------------------------------- cases
await caseRun('apply registers the three routes and disposes them', async () => {
  const { ctx, routes } = makeCtx()
  const dispose = module_.apply(ctx, { provider: '', model: '' })
  assert.equal(routes.length, 3)
  assert.deepEqual(
    routes.map((route) => route.path).sort(),
    ['/dsh-prompt/api/config', '/dsh-prompt/api/enhance', '/dsh-prompt/api/ping'],
  )
  assert.ok(routes.every((route) => route.kind === 'exact'))
  if (typeof dispose === 'function') dispose()
})

await caseRun('ping reports the plugin identity and styles', async () => {
  const { ctx, routes } = makeCtx()
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/ping')))
  assert.equal(response.status, 200)
  assert.equal(response.payload.name, 'prompt-enhancer')
  assert.ok(Array.isArray(response.payload.styles))
  assert.ok(response.payload.styles.includes('general'))
})

await caseRun('config reports the default style and the limits', async () => {
  const { ctx, routes } = makeCtx()
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/config')))
  assert.equal(response.status, 200)
  assert.equal(response.payload.style, 'general')
  assert.ok(response.payload.limits.maxOutputTokens > 0)
  assert.ok(response.payload.limits.timeoutMs > 0)
})

await caseRun('an empty draft is rejected before any model call', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: '   ' }),
  })
  assert.equal(response.status, 400)
  assert.equal(llm.calls.length, 0)
})

await caseRun('an oversized draft is rejected', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'x'.repeat(20000) }),
  })
  assert.equal(response.status, 413)
  assert.equal(llm.calls.length, 0)
})

await caseRun('a wrong method is rejected with Allow', async () => {
  const { ctx, routes } = makeCtx()
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')))
  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
})

await caseRun('malformed JSON is rejected', async () => {
  const { ctx, routes } = makeCtx()
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: 'not-json',
  })
  assert.equal(response.status, 400)
})

await caseRun('a cross-site request is refused', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
    headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(response.status, 403)
  assert.equal(llm.calls.length, 0)
})

await caseRun('a matching origin is accepted and a mismatched one is refused', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm, defaults: { currentSelection: () => ({ provider: 'p', model: 'm' }) } })
  module_.apply(ctx, { provider: '', model: '' })
  const route = routes.find((entry) => entry.path.endsWith('/enhance'))
  const refused = await call(route, {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
    headers: { origin: 'http://evil.example', host: '127.0.0.1:56973' },
  })
  assert.equal(refused.status, 403)
  const accepted = await call(route, {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
    headers: { origin: 'http://127.0.0.1:56973', host: '127.0.0.1:56973' },
  })
  assert.equal(accepted.status, 200)
})

await caseRun('the request route pair wins over every other source', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'cfg-p', model: 'cfg-m' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', provider: 'req-p', model: 'req-m' }),
  })
  assert.equal(response.status, 200)
  assert.equal(llm.calls[0].config.provider, 'req-p')
  assert.equal(llm.calls[0].config.model, 'req-m')
  assert.deepEqual(response.payload.route, { provider: 'req-p', model: 'req-m' })
})

await caseRun('the Session route is used when the request names none', async () => {
  const llm = makeLlm()
  const session = { requestHeader: () => ({ config: { provider: 'sess-p', model: 'sess-m' } }) }
  const { ctx, routes } = makeCtx({
    llm,
    sessions: { get: (id) => (id === 'session-1' ? session : undefined) },
    defaults: { currentSelection: () => ({ provider: 'def-p', model: 'def-m' }) },
  })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', sessionId: 'session-1' }),
  })
  assert.equal(response.status, 200)
  assert.equal(llm.calls[0].config.provider, 'sess-p')
})

await caseRun('a Session without a header falls through to the configured pair', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({
    llm,
    sessions: { get: () => ({ requestHeader: () => undefined }) },
    defaults: { currentSelection: () => ({ provider: 'def-p', model: 'def-m' }) },
  })
  module_.apply(ctx, { provider: 'cfg-p', model: 'cfg-m' })
  await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', sessionId: 'session-1' }),
  })
  assert.equal(llm.calls[0].config.provider, 'cfg-p')
})

await caseRun('the default model selection is the last resort', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm, defaults: { currentSelection: () => ({ provider: 'def-p', model: 'def-m' }) } })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 200)
  assert.equal(llm.calls[0].config.provider, 'def-p')
})

await caseRun('no route at all reports 503', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: '', model: '' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 503)
  assert.equal(llm.calls.length, 0)
})

await caseRun('the system prompt carries the style directive and the request is bounded', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: '写个登录页', style: 'structured' }),
  })
  assert.equal(response.status, 200)
  const options = llm.calls[0].options
  assert.match(options.system, /structured brief/u)
  assert.equal(options.purpose, 'prompt-enhance')
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.messages[0].content[0].text, '写个登录页')
  assert.ok(llm.calls[0].config.maxTokens > 0)
})

await caseRun('an unknown style falls back to general', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', style: 'nonsense' }),
  })
  assert.equal(response.status, 200)
  assert.equal(response.payload.style, 'general')
})

await caseRun('a fenced answer is unwrapped', async () => {
  const llm = makeLlm({ text: '```markdown\n更强的提示词\n```' })
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.payload.enhanced, '更强的提示词')
})

await caseRun('a labelled answer is unwrapped', async () => {
  const llm = makeLlm({ text: '增强后的提示词：更强的提示词' })
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.payload.enhanced, '更强的提示词')
})

await caseRun('an error finish becomes 502 with the model message', async () => {
  const llm = makeLlm({ finish: { kind: 'error', failure: { message: 'quota exceeded', code: 'RATE_LIMIT' } } })
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 502)
  assert.equal(response.payload.error, 'quota exceeded')
})

await caseRun('a prepareCall throw becomes 502', async () => {
  const llm = makeLlm({ throwOnPrepare: new Error('no adapter registered') })
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 502)
  assert.equal(response.payload.error, 'no adapter registered')
})

await caseRun('an empty model answer becomes 502', async () => {
  const llm = makeLlm({ text: '   ' })
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 502)
})

await caseRun('a missing llm service reports 503', async () => {
  const { ctx, routes } = makeCtx({ llm: undefined })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  const response = await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(response.status, 503)
})

await caseRun('CRLF and surrounding whitespace are normalized before the call', async () => {
  const llm = makeLlm()
  const { ctx, routes } = makeCtx({ llm })
  module_.apply(ctx, { provider: 'p', model: 'm' })
  await call(routes.find((route) => route.path.endsWith('/enhance')), {
    method: 'POST',
    body: JSON.stringify({ text: '\r\n  hello\r\nworld  \r\n' }),
  })
  assert.equal(llm.calls[0].options.messages[0].content[0].text, 'hello\nworld')
})

// ------------------------------------------------------------------- report
for (const line of results) console.log(line)
const failures = results.filter((line) => line.startsWith('FAIL')).length
console.log(`\n${results.length - failures}/${results.length} checks passed`)
if (failures > 0) process.exitCode = 1
