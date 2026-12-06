/**
 * dsh-prompt-enhancer — Host half.
 *
 * The capability is "rewrite the composer draft into a stronger prompt". The
 * rewrite is one auxiliary model call, so it belongs on the Host: the browser
 * must never hold provider credentials or pick a route.
 *
 * HTTP surface (same-origin browser requests only):
 *
 *   GET  /dsh-prompt/api/ping     -> { ok, name, version, styles }
 *   GET  /dsh-prompt/api/config   -> { version, style, styles, limits }
 *   POST /dsh-prompt/api/enhance  -> { ok, enhanced, style, route, unchanged }
 *                                    body: { text, style?, sessionId?, provider?, model? }
 *
 * Route resolution, in order:
 *
 *   1. an explicit `provider`/`model` pair in the request body;
 *   2. the route the target Session last used (its `request/header`), so the
 *      rewrite runs on the same model the conversation runs on;
 *   3. the plugin row's configured pair;
 *   4. the live default model selection of this Host.
 *
 * The call follows the shipped auxiliary-request policy (`dsh-session-title-llm`):
 * one prepared call, a bounded input, a bounded output-token cap, an end-to-end
 * deadline, and cancellation. Unlike a title request it appends no Session
 * event: the rewrite is a draft-time helper, so the session log stays exactly
 * the record of what the user actually sent.
 *
 * Failures are returned as an HTTP status plus `{ error }`; the Client shows the
 * message and keeps the draft untouched.
 */

const PLUGIN_NAME = 'prompt-enhancer'
const API = '/dsh-prompt/api'
const VERSION = 1

const MAX_INPUT_BYTES = 24_000
const MAX_OUTPUT_TOKENS = 2_400
const TIMEOUT_MS = 45_000
const MAX_REQUEST_BYTES = 256 * 1024
const MAX_DRAFT_CHARS = 12_000

const STYLE_GENERAL = 'general'

/**
 * Enhancement directives. `general` is the default and the only style the
 * composer control uses; the others stay available over HTTP so a later
 * control, a script, or the agent can ask for a narrower rewrite.
 */
const STYLES = {
  [STYLE_GENERAL]: {
    label: { zh: '通用补全', en: 'General' },
    directive: [
      'Keep the author’s intent, language, and every concrete fact (paths, names, numbers, commands, quoted text).',
      'Fill in what a strong prompt needs but the draft leaves implicit: the goal, the constraints and boundaries, the expected output shape, and how the result will be judged.',
      'Make implicit acceptance criteria explicit instead of inventing requirements.',
      'If the draft is a question, keep it a question and sharpen what an answer must cover.',
      'If the draft is already precise, tighten the wording rather than padding it.',
    ].join('\n'),
  },
  structured: {
    label: { zh: '结构化', en: 'Structured' },
    directive: [
      'Rewrite the draft as a structured brief with these sections, in this order, dropping a section only when the draft truly has nothing to say about it:',
      '  Goal — one or two sentences on the outcome.',
      '  Context — the facts and constraints the responder needs.',
      '  Requirements — a short bulleted list of what the answer must do.',
      '  Output — the exact shape, format, and length of the deliverable.',
      '  Done when — the acceptance checks.',
      'Keep every concrete fact from the draft; add nothing that contradicts it.',
    ].join('\n'),
  },
  technical: {
    label: { zh: '技术任务', en: 'Technical' },
    directive: [
      'Rewrite the draft as an engineering task: name the concrete files, commands, environments, and versions it implies, state the constraints (compatibility, performance, style, no-go zones), and specify the verification step that proves the change works.',
      'Never invent a file path, flag, or API that the draft does not support; mark a genuine unknown as an open question instead.',
    ].join('\n'),
  },
  writing: {
    label: { zh: '写作与文案', en: 'Writing' },
    directive: [
      'Rewrite the draft as a writing brief: audience, purpose, tone and register, length, structure, and the points that must land.',
      'Keep the author’s voice and any facts they supplied; do not add claims.',
    ].join('\n'),
  },
  research: {
    label: { zh: '调研与分析', en: 'Research' },
    directive: [
      'Rewrite the draft as a research question: the decision it informs, the scope and time window, the sub-questions to cover, the evidence and sources that count, and the deliverable (comparison table, recommendation, memo).',
      'State what would make an answer wrong or out of scope.',
    ].join('\n'),
  },
}

const SYSTEM_PROMPT = [
  'You rewrite a user’s rough draft into a stronger prompt for an AI coding agent.',
  '',
  'Rules:',
  '- Return ONLY the rewritten prompt. No preamble, no explanation, no surrounding quotes, no markdown fence.',
  '- Write it in the same language as the draft.',
  '- Preserve every concrete detail the author supplied: file paths, identifiers, commands, versions, numbers, names, and quoted text. Never silently drop or contradict one.',
  '- Do not invent facts, requirements, or constraints the draft does not support. When something is genuinely unknown, either leave it out or ask it as an explicit open question inside the prompt.',
  '- Prefer specificity over length. A rewrite that is longer but vaguer is worse than the original.',
  '- Keep the author’s intent: a request stays a request, a question stays a question, a bug report stays a bug report.',
].join('\n')

/** Per-style directive block appended to the system prompt. */
function styleDirective(style) {
  const entry = Object.hasOwn(STYLES, style) ? STYLES[style] : STYLES[STYLE_GENERAL]
  return ['Enhancement direction:', entry.directive].join('\n')
}

function send(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

/**
 * Cheap same-origin guard: refuse explicit cross-site fetches and origins that
 * do not match the served host, so another page cannot drive the model call.
 */
function refused(request, response) {
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    send(response, 403, { error: 'cross-site request refused' })
    return true
  }
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin === 'string' && typeof host === 'string' && /^https?:\/\//i.test(origin)) {
    try {
      if (new URL(origin).host !== host) {
        send(response, 403, { error: 'origin mismatch' })
        return true
      }
    } catch {
      send(response, 400, { error: 'malformed origin' })
      return true
    }
  }
  return false
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        reject(failure(413, 'request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(failure(400, 'invalid JSON body'))
      }
    })
    request.on('error', reject)
  })
}

function failure(status, message) {
  return Object.assign(new Error(message), { status })
}

/** Normalize the draft: CRLF to LF, no leading or trailing blank space. */
function cleanDraft(value) {
  if (typeof value !== 'string') return ''
  return value.replaceAll('\r\n', '\n').replace(/^\s+|\s+$/gu, '')
}

/** Remove the wrappers a model sometimes adds around an otherwise clean answer. */
function unwrap(raw) {
  let text = String(raw || '').replaceAll('\r\n', '\n').trim()
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/u.exec(text)
  if (fenced !== null) text = fenced[1].trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    const quoted = (first === '"' && last === '"') || (first === '“' && last === '”') || (first === '「' && last === '」')
    if (quoted) {
      const inner = text.slice(1, -1)
      // Only unwrap when the quote pair is not part of the prompt itself.
      if (!inner.includes(first) && !inner.includes(last)) text = inner.trim()
    }
  }
  const prefixed = /^(?:enhanced prompt|rewritten prompt|improved prompt|enhanced|增强后的提示词|改写后的提示词)\s*[:：]\s*/iu.exec(text)
  if (prefixed !== null) text = text.slice(prefixed[0].length).trim()
  return text
}

function explicitRoute(candidate) {
  if (candidate === null || typeof candidate !== 'object') return undefined
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : ''
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/** Route resolution: request pair, session route, configured pair, then the live default. */
function resolveRoute(ctx, config, request) {
  const fromRequest = explicitRoute(request)
  if (fromRequest !== undefined) return fromRequest

  const fromSession = sessionRoute(ctx, request.sessionId)
  if (fromSession !== undefined) return fromSession

  const fromConfig = explicitRoute(config)
  if (fromConfig !== undefined) return fromConfig

  const defaults = ctx.get('agentDefaultModel')
  if (defaults !== undefined && typeof defaults.currentSelection === 'function') {
    const selection = explicitRoute(defaults.currentSelection())
    if (selection !== undefined) return selection
  }
  throw failure(503, 'no model route is available for the prompt enhancer')
}

/** The provider/model pair the Session last requested, when it has one. */
function sessionRoute(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const sessions = ctx.get('sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  const session = sessions.get(sessionId)
  if (session === undefined || session === null) return undefined
  try {
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    return explicitRoute(header === undefined ? undefined : header.config)
  } catch {
    return undefined
  }
}

/** Accumulate text from a chunk stream and keep the last terminal finish reason. */
function collector() {
  let text = ''
  let finish
  return {
    push(chunk) {
      if (chunk === null || typeof chunk !== 'object') return
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        return
      }
      if (chunk.type === 'block-end' && chunk.block !== null && typeof chunk.block === 'object' && chunk.block.type === 'text') {
        // Some adapters settle a text block without having sent deltas for it.
        if (text === '') text = String(chunk.block.text || '')
        return
      }
      if (chunk.type === 'finish') finish = chunk.reason
    },
    result() {
      return { text, finish }
    },
  }
}

/**
 * Run one auxiliary rewrite. Everything bounded lives here: input bytes, output
 * tokens, wall-clock deadline, and caller cancellation.
 */
async function enhance(ctx, config, request) {
  const draft = cleanDraft(request.text)
  if (draft === '') throw failure(400, 'text is required')
  if (draft.length > MAX_DRAFT_CHARS) throw failure(413, `the draft exceeds ${MAX_DRAFT_CHARS} characters`)
  if (Buffer.byteLength(draft, 'utf8') > MAX_INPUT_BYTES) throw failure(413, `the draft exceeds ${MAX_INPUT_BYTES} bytes`)

  const style = typeof request.style === 'string' && Object.hasOwn(STYLES, request.style) ? request.style : STYLE_GENERAL
  const route = resolveRoute(ctx, config, request)

  const llm = ctx.get('llm')
  if (llm === undefined || typeof llm.prepareCall !== 'function') {
    throw failure(503, 'the LLM service is not available in this profile')
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(failure(504, 'the prompt rewrite timed out')), TIMEOUT_MS)
  try {
    const call = await llm.prepareCall({ ...route, maxTokens: MAX_OUTPUT_TOKENS }, controller.signal)
    const sessionId = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
    const options = {
      ...call.config,
      messages: [{ role: 'user', content: [{ type: 'text', text: draft }] }],
      system: `${SYSTEM_PROMPT}\n\n${styleDirective(style)}`,
      purpose: 'prompt-enhance',
      signal: controller.signal,
      ...(sessionId === undefined ? {} : { sessionId }),
    }
    const sink = collector()
    for await (const chunk of call.stream(options)) sink.push(chunk)
    const { text, finish } = sink.result()
    if (finish !== undefined && finish.kind === 'error') {
      const message = finish.failure && typeof finish.failure.message === 'string' ? finish.failure.message : 'the model call failed'
      throw failure(502, message)
    }
    if (finish !== undefined && finish.kind === 'aborted') {
      throw failure(controller.signal.aborted ? 504 : 499, 'the prompt rewrite was cancelled')
    }
    const enhanced = unwrap(text)
    if (enhanced === '') throw failure(502, 'the model returned an empty rewrite')
    return {
      ok: true,
      enhanced,
      style,
      route: { provider: route.provider, model: route.model },
      unchanged: enhanced === draft,
    }
  } catch (error) {
    if (error !== null && typeof error === 'object' && typeof error.status === 'number') throw error
    if (controller.signal.aborted) throw failure(504, 'the prompt rewrite timed out')
    const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
    throw failure(502, message)
  } finally {
    clearTimeout(timer)
  }
}

function routes(ctx, config) {
  const list = []
  const on = (method, suffix, run) => {
    list.push({
      kind: 'exact',
      path: `${API}/${suffix}`,
      handler: (request, response) => {
        if (refused(request, response)) return
        if (request.method !== method) {
          response.setHeader('allow', method)
          send(response, 405, { error: `method ${request.method} not allowed` })
          return
        }
        Promise.resolve()
          .then(() => run(request, response))
          .then((payload) => {
            if (!response.headersSent) send(response, 200, payload === undefined ? { ok: true } : payload)
          })
          .catch((error) => {
            if (response.headersSent) {
              response.destroy()
              return
            }
            const status = typeof error?.status === 'number' ? error.status : 500
            send(response, status, { error: String(error?.message || error) })
          })
      },
    })
  }

  on('GET', 'ping', () => ({
    ok: true,
    name: PLUGIN_NAME,
    version: VERSION,
    styles: Object.keys(STYLES),
  }))

  on('GET', 'config', () => ({
    version: VERSION,
    style: STYLE_GENERAL,
    styles: Object.entries(STYLES).map(([id, entry]) => ({ id, label: entry.label })),
    limits: {
      maxInputBytes: MAX_INPUT_BYTES,
      maxDraftChars: MAX_DRAFT_CHARS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      timeoutMs: TIMEOUT_MS,
    },
  }))

  on('POST', 'enhance', async (request) => {
    const input = await readJson(request)
    return enhance(ctx, config, input)
  })

  return list
}

export const name = PLUGIN_NAME

export const inject = ['webServer']

export function apply(ctx, config) {
  const resolved = {
    provider: typeof config?.provider === 'string' ? config.provider : '',
    model: typeof config?.model === 'string' ? config.model : '',
  }
  ctx.effect(() => {
    const disposers = routes(ctx, resolved).map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // A disposed web server may already have dropped its route table.
        }
      }
    }
  }, 'prompt-enhancer: routes')
}
