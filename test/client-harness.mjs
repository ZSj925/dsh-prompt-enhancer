#!/usr/bin/env node
/**
 * Static + hook-level harness for dsh-prompt-enhancer/lib/client.js.
 *
 * Loads the browser module under stubs for `window.__ModuleLoader__`, `react`
 * and the Cordis client context, then drives the registered composer control
 * through its states and click paths. No browser required.
 *
 * usage: node test/client-harness.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const source = fs.readFileSync(path.join(pluginDir, 'lib', 'client.js'), 'utf8')

// ---------------------------------------------------------------- react stub
let hookStates = []
let hookIndex = 0
let rerender = () => {}

function useStateImpl(initial) {
  const index = hookIndex
  hookIndex += 1
  if (!(index in hookStates)) hookStates[index] = typeof initial === 'function' ? initial() : initial
  const set = (value) => {
    hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value
    rerender()
  }
  return [hookStates[index], set]
}

function useRefImpl(initial) {
  const index = hookIndex
  hookIndex += 1
  if (!(index in hookStates)) hookStates[index] = { current: initial }
  return hookStates[index]
}

function useEffectImpl(effect, deps) {
  const index = hookIndex
  hookIndex += 1
  const previous = hookStates[index]
  const changed =
    previous === undefined ||
    deps === undefined ||
    previous.deps === undefined ||
    deps.some((dep, i) => dep !== previous.deps[i])
  if (changed) {
    if (typeof previous?.cleanup === 'function') previous.cleanup()
    const cleanup = effect()
    hookStates[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
}

const reactStub = {
  createElement(type, props, ...children) {
    const flat = children.length === 1 ? children[0] : children
    return { type, props: props ?? {}, children: flat }
  },
  useState: useStateImpl,
  useRef: useRefImpl,
  useEffect: useEffectImpl,
}

// ------------------------------------------------------------ browser stubs
let loadedDefinition
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      loadedDefinition = definition
    },
  },
}
Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'zh-CN' },
  configurable: true,
  writable: true,
})

const styleTags = []
globalThis.document = {
  getElementById(id) {
    return styleTags.find((tag) => tag.id === id) ?? null
  },
  createElement(tagName) {
    return {
      tagName: tagName.toUpperCase(),
      id: '',
      textContent: '',
      dataset: {},
      parentNode: null,
      remove() {
        const at = styleTags.indexOf(this)
        if (at >= 0) styleTags.splice(at, 1)
      },
    }
  },
  head: {
    appendChild(tag) {
      styleTags.push(tag)
      tag.parentNode = this
    },
  },
}

// Notice timers must not keep the process alive.
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms) => {
  const handle = realSetTimeout(fn, ms)
  handle.unref?.()
  return handle
}

// ------------------------------------------------------------ fetch double
let fetchHandler = async () => {
  throw new Error('fetch not installed')
}
const fetchCalls = []
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url, init })
  const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : undefined
  return fetchHandler(url, body, init)
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    },
  }
}

// ------------------------------------------------------------------- loader
const requireStub = (name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
}
new Function('window', source)(globalThis.window)
assert.ok(loadedDefinition !== undefined, 'client.js must call window.__ModuleLoader__.load')
assert.equal(loadedDefinition.id, 'dsh-prompt-enhancer')

const browserModule = loadedDefinition.factory(requireStub)
assert.ok(browserModule !== undefined && typeof browserModule.apply === 'function')

// --------------------------------------------------------------------- ctx
const effects = []
const registrations = []
const dicts = []
let slotInjectCall = null

const fakeCtx = {
  get() {
    return undefined
  },
  locale: {
    bind() {
      return (key) => `t:${key}`
    },
    register(ns, value) {
      dicts.push({ ns, value })
      return () => {}
    },
  },
  effect(fn, label) {
    effects.push({ label, cleanup: fn() })
    return () => {}
  },
  slots: {
    inject(slot, callback) {
      slotInjectCall = slot
      return callback()
    },
    register(options, Component) {
      registrations.push({ options, Component })
      return () => {}
    },
  },
}

browserModule.apply(fakeCtx)

// ------------------------------------------------------------ assertions (1)
assert.equal(slotInjectCall, 'conversation.input.left', 'must inject the composer tool-row slot')
assert.equal(registrations.length, 1, 'exactly one slot entry')
const registration = registrations[0]
assert.equal(registration.options.name, 'conversation.input.left')
assert.equal(registration.options.id, 'prompt-enhancer')
assert.equal(registration.options.locale, 'prompt-enhancer')
assert.equal(typeof registration.options.label, 'function')
assert.equal(registration.options.label(), 't:button')

assert.equal(dicts.length, 1, 'locale dictionaries registered once')
assert.equal(dicts[0].value.zh.button, '增强')
assert.equal(typeof dicts[0].value.en.button, 'string')

const styleEffect = effects.find((entry) => entry.label.includes('styles'))
assert.ok(styleEffect !== undefined, 'style effect installed')
assert.equal(styleTags.length, 1, 'style tag present')

// ---------------------------------------------------------------- render api
const Page = registration.Component

function flatten(vnode, out = []) {
  if (vnode === null || vnode === undefined || vnode === false) return out
  if (Array.isArray(vnode)) {
    for (const child of vnode) flatten(child, out)
    return out
  }
  if (typeof vnode !== 'object') return out
  out.push(vnode)
  flatten(vnode.children, out)
  return out
}

const findButton = (vnode) =>
  flatten(vnode).find((node) => node.type === 'button' && node.props && node.props['data-dsh-prompt-enhancer'] === 'button')
const findNotice = (vnode) =>
  flatten(vnode).find((node) => node.props && node.props['data-dsh-prompt-enhancer-notice'] !== undefined)
const findUndo = (vnode) =>
  flatten(vnode).find((node) => node.type === 'button' && node.props && node.props.className === 'dsh-pe-undo')

function makeHarness({ input } = {}) {
  const state = input ?? { draft: '', attachmentIds: [], phase: 'plain', occurrences: [] }
  const inputActions = {
    setDraftCalls: [],
    submitCalls: 0,
    setDraft(text) {
      this.setDraftCalls.push(text)
      state.draft = text
    },
    submit() {
      this.submitCalls += 1
    },
  }
  hookStates = []
  hookIndex = 0
  let tree
  const render = () => {
    hookIndex = 0
    tree = Page({
      sessionId: 'session-1',
      t: (key, vars) =>
        vars === undefined ? `t:${key}` : `t:${key}${JSON.stringify(vars)}`,
      useInput: () => state,
      inputActions,
    })
    return tree
  }
  rerender = render
  return { render, inputActions, state, getTree: () => tree }
}

function dispatch(tree) {
  const button = findButton(tree)
  assert.ok(button !== undefined, 'button node must render')
  let prevented = 0
  const result = button.props.onClick({ preventDefault: () => (prevented += 1), stopPropagation: () => {} })
  assert.equal(prevented, 1, 'click must prevent the default action')
  return result
}

/** Drain the microtask queue so a fire-and-forget click handler settles. */
async function flush() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

async function click(tree) {
  dispatch(tree)
  await flush()
}

// ------------------------------------------------------------------- cases
const results = []
async function caseRun(name, fn) {
  fetchCalls.length = 0
  try {
    await fn()
    results.push(`ok   ${name}`)
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`)
    process.exitCode = 1
  }
}

await caseRun('empty draft disables the control and never calls the Host', async () => {
  const h = makeHarness({ input: { draft: '   ', attachmentIds: [], phase: 'plain', occurrences: [] } })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, true)
  await click(h.getTree())
  assert.equal(fetchCalls.length, 0)
})

await caseRun('a reference chip disables the control (no lossy rewrite)', async () => {
  const h = makeHarness({
    input: { draft: '看这个', attachmentIds: [], phase: 'plain', occurrences: [{ id: 1 }] },
  })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['data-dsh-prompt-enhancer-state'], 'disabled')
})

await caseRun('a slash command disables the control', async () => {
  const h = makeHarness({ input: { draft: '/goal keep', attachmentIds: [], phase: 'plain', occurrences: [] } })
  assert.equal(findButton(h.render()).props.disabled, true)
})

await caseRun('a frozen composer phase disables the control', async () => {
  const h = makeHarness({ input: { draft: 'abc', attachmentIds: [], phase: 'sending', occurrences: [] } })
  assert.equal(findButton(h.render()).props.disabled, true)
})

await caseRun('a successful rewrite replaces the draft and never submits', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '更强的提示词', unchanged: false })
  const h = makeHarness({ input: { draft: '写个登录页', attachmentIds: [], phase: 'plain', occurrences: [] } })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, false)
  assert.equal(button.props['data-dsh-prompt-enhancer-state'], 'idle')
  await click(h.getTree())
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].url, '/dsh-prompt/api/enhance')
  assert.equal(fetchCalls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), { text: '写个登录页', sessionId: 'session-1' })
  assert.deepEqual(h.inputActions.setDraftCalls, ['更强的提示词'])
  assert.equal(h.inputActions.submitCalls, 0, 'the rewrite is never auto-sent')
  const notice = findNotice(h.getTree())
  assert.ok(notice !== undefined, 'success notice shown')
  assert.equal(notice.props['data-dsh-prompt-enhancer-tone'], 'ok')
})

await caseRun('undo restores the pre-enhancement draft', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '改写后', unchanged: false })
  const h = makeHarness({ input: { draft: '原始草稿', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.equal(h.state.draft, '改写后')
  const undo = findUndo(h.getTree())
  assert.ok(undo !== undefined, 'undo control offered after a rewrite')
  undo.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.equal(h.state.draft, '原始草稿')
  assert.equal(findUndo(h.getTree()), undefined, 'undo disappears once used')
})

await caseRun('an unchanged rewrite leaves the draft alone and says so', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '已经很清楚', unchanged: true })
  const h = makeHarness({ input: { draft: '已经很清楚', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.deepEqual(h.inputActions.setDraftCalls, [])
  const notice = findNotice(h.getTree())
  assert.equal(notice.props['data-dsh-prompt-enhancer-notice'], 't:unchangedTip')
})

await caseRun('a Host error surfaces its message and keeps the draft', async () => {
  fetchHandler = async () => jsonResponse(502, { error: 'the model call failed' })
  const h = makeHarness({ input: { draft: '保留我', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.deepEqual(h.inputActions.setDraftCalls, [], 'draft untouched on failure')
  const notice = findNotice(h.getTree())
  assert.equal(notice.props['data-dsh-prompt-enhancer-notice'], 'the model call failed')
  assert.equal(notice.props['data-dsh-prompt-enhancer-tone'], 'error')
})

await caseRun('a network failure is reported without touching the draft', async () => {
  fetchHandler = async () => {
    throw new Error('Failed to fetch')
  }
  const h = makeHarness({ input: { draft: '网络断了', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.deepEqual(h.inputActions.setDraftCalls, [])
  const notice = findNotice(h.getTree())
  assert.equal(notice.props['data-dsh-prompt-enhancer-notice'], 't:offline')
})

await caseRun('typing during the rewrite keeps the newer draft', async () => {
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  fetchHandler = async () => {
    await pending
    return jsonResponse(200, { ok: true, enhanced: '改写后', unchanged: false })
  }
  const h = makeHarness({ input: { draft: '原始', attachmentIds: [], phase: 'plain', occurrences: [] } })
  const dispatch = click(h.render())
  h.state.draft = '用户又改了'
  release()
  await dispatch
  assert.deepEqual(h.inputActions.setDraftCalls, [], 'a newer draft is never overwritten')
  const notice = findNotice(h.getTree())
  assert.equal(notice.props['data-dsh-prompt-enhancer-notice'], 't:changedTip')
  assert.equal(notice.props['data-dsh-prompt-enhancer-tone'], 'info')
})

await caseRun('a second click while the first rewrite is in flight is ignored', async () => {
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  fetchHandler = async () => {
    await pending
    return jsonResponse(200, { ok: true, enhanced: '改写后', unchanged: false })
  }
  const h = makeHarness({ input: { draft: '只跑一次', attachmentIds: [], phase: 'plain', occurrences: [] } })
  const tree = h.render()
  const button = findButton(tree)
  const first = button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  const second = button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  release()
  await Promise.all([first, second])
  assert.equal(fetchCalls.length, 1, 'exactly one Host call')
})

await caseRun('the pending state is published on the control', async () => {
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  fetchHandler = async () => {
    await pending
    return jsonResponse(200, { ok: true, enhanced: '改写后', unchanged: false })
  }
  const h = makeHarness({ input: { draft: '进行中', attachmentIds: [], phase: 'plain', occurrences: [] } })
  const dispatch = click(h.render())
  const during = findButton(h.getTree())
  assert.equal(during.props['data-dsh-prompt-enhancer-state'], 'pending')
  assert.equal(during.props['aria-busy'], 'true')
  assert.equal(during.props.disabled, true)
  release()
  await dispatch
  assert.equal(findButton(h.getTree()).props['data-dsh-prompt-enhancer-state'], 'idle')
})

await caseRun('an empty rewrite from the Host is treated as a failure', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '   ', unchanged: false })
  const h = makeHarness({ input: { draft: '原稿', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.deepEqual(h.inputActions.setDraftCalls, [])
  assert.equal(findNotice(h.getTree()).props['data-dsh-prompt-enhancer-tone'], 'error')
})

// ---------------------------------------------------------- file attachments
/** One dropped-file chip as the composer projects it. */
function fileChip({ offset, label = 'main.ts', path = 'src/main.ts' }) {
  return {
    occurrenceId: `occ-${offset}`,
    source: 'reference',
    ref: path,
    offset,
    length: path.length,
    label,
    appearance: 'file',
    clipboardText: path,
  }
}

await caseRun('a draft with a file chip can be enhanced (the reported bug)', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '请修复 src/main.ts 的登录问题', unchanged: false })
  const path = 'src/main.ts'
  const draft = `修一下 ${path}`
  const h = makeHarness({
    input: { draft, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, false, 'a file chip must not disable the control')
  assert.equal(button.props['data-dsh-prompt-enhancer-state'], 'idle')
  await click(h.getTree())
  assert.equal(fetchCalls.length, 1, 'the Host is actually called')
})

await caseRun('only the prose is sent, never the file mention', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '更强的提示词 src/main.ts', unchanged: false })
  const draft = '修一下 src/main.ts'
  const h = makeHarness({
    input: { draft, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  await click(h.render())
  const sent = JSON.parse(fetchCalls[0].init.body)
  assert.equal(sent.text, '修一下 ', 'the file mention is not part of the rewrite input')
})

await caseRun('the rewrite keeps the file chip, re-placed inside the new text', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '请修复 src/main.ts 的登录问题', unchanged: false })
  const path = 'src/main.ts'
  const draft = `修一下 ${path}`
  const h = makeHarness({
    input: { draft, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  await click(h.render())
  const next = h.inputActions.setDraftCalls[0]
  assert.equal(typeof next, 'object', 'a semantic draft is needed to restore chips')
  assert.equal(next.text, '请修复 src/main.ts 的登录问题')
  assert.equal(next.references.length, 1, 'the chip survives the rewrite')
  const ref = next.references[0]
  assert.equal(ref.source, 'reference')
  assert.equal(ref.ref, path)
  assert.equal(ref.appearance, 'file')
  assert.equal(next.text.slice(ref.offset, ref.offset + ref.length), path, 'offset points at the mention')
})

await caseRun('a chip the model dropped is re-appended rather than lost', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '请修复登录问题', unchanged: false })
  const path = 'src/main.ts'
  const draft = `修一下 ${path}`
  const h = makeHarness({
    input: { draft, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  await click(h.render())
  const next = h.inputActions.setDraftCalls[0]
  assert.equal(next.references.length, 1, 'the reference must not be dropped')
  const ref = next.references[0]
  assert.ok(next.text.includes(path), 'the mention is restored into the text')
  assert.equal(next.text.slice(ref.offset, ref.offset + ref.length), path)
})

await caseRun('two chips keep their relative order', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '对照 src/a.ts 与 src/b.ts', unchanged: false })
  const draft = '对照 src/a.ts 与 src/b.ts'
  const h = makeHarness({
    input: {
      draft,
      attachmentIds: ['a1', 'a2'],
      phase: 'plain',
      occurrences: [
        fileChip({ offset: 3, label: 'a.ts', path: 'src/a.ts' }),
        fileChip({ offset: 14, label: 'b.ts', path: 'src/b.ts' }),
      ],
    },
  })
  await click(h.render())
  const next = h.inputActions.setDraftCalls[0]
  assert.equal(next.references.length, 2)
  assert.deepEqual(
    next.references.map((ref) => ref.ref),
    ['src/a.ts', 'src/b.ts'],
    'document order is preserved',
  )
  const sorted = next.references.slice().sort((a, b) => a.offset - b.offset)
  assert.deepEqual(next.references.map((r) => r.offset), sorted.map((r) => r.offset))
  for (const ref of next.references) {
    assert.equal(next.text.slice(ref.offset, ref.offset + ref.length), ref.clipboardText)
  }
})

await caseRun('a folder chip is allowed too', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '看一下 src/ 目录', unchanged: false })
  const folder = {
    occurrenceId: 'occ-0',
    source: 'reference',
    ref: 'src/',
    offset: 0,
    length: 4,
    label: 'src/',
    appearance: 'folder',
    clipboardText: 'src/',
  }
  const h = makeHarness({ input: { draft: '看一下 src/', attachmentIds: [], phase: 'plain', occurrences: [folder] } })
  assert.equal(findButton(h.render()).props.disabled, false)
})

await caseRun('a session quote chip still disables the control', async () => {
  const quote = { occurrenceId: 'q1', source: 'session', ref: 'session-9', offset: 0, length: 5, label: '会话', clipboardText: 'abcde' }
  const h = makeHarness({ input: { draft: 'abcde 总结', attachmentIds: [], phase: 'plain', occurrences: [quote] } })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, true, 'non-file chips keep the original guard')
  assert.equal(button.props['data-dsh-prompt-enhancer-state'], 'disabled')
})

await caseRun('attachments without any prose explain what is missing', async () => {
  const path = 'src/main.ts'
  const h = makeHarness({
    input: { draft: ` ${path}`, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 1 })] },
  })
  const button = findButton(h.render())
  assert.equal(button.props.disabled, true, 'no prose means nothing to rewrite')
  assert.equal(button.props.title, 't:noTextTip')
})

await caseRun('after a rewrite with files, undo restores text and chips together', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '请修复 src/main.ts 的登录问题', unchanged: false })
  const path = 'src/main.ts'
  const draft = `修一下 ${path}`
  const h = makeHarness({
    input: { draft, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  await click(h.render())
  const undo = findUndo(h.getTree())
  assert.ok(undo !== undefined, 'undo is offered')
  undo.props.onClick({ preventDefault() {}, stopPropagation() {} })
  const restored = h.inputActions.setDraftCalls[1]
  assert.equal(restored.text, draft, 'the original text comes back')
  assert.equal(restored.references.length, 1, 'and so does the chip')
  assert.equal(restored.text.slice(restored.references[0].offset, restored.references[0].offset + restored.references[0].length), path)
})

await caseRun('the success notice mentions the kept attachments', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '请修复 src/main.ts 的问题', unchanged: false })
  const path = 'src/main.ts'
  const h = makeHarness({
    input: { draft: `修一下 ${path}`, attachmentIds: ['a1'], phase: 'plain', occurrences: [fileChip({ offset: 4 })] },
  })
  await click(h.render())
  const notice = findNotice(h.getTree())
  assert.equal(notice.props['data-dsh-prompt-enhancer-tone'], 'ok')
  assert.match(notice.props['data-dsh-prompt-enhancer-notice'], /doneWithFilesTip/u)
  assert.match(notice.props['data-dsh-prompt-enhancer-notice'], /"count":1/u)
})

await caseRun('a plain-text rewrite still passes a bare string (no chips involved)', async () => {
  fetchHandler = async () => jsonResponse(200, { ok: true, enhanced: '更强的提示词', unchanged: false })
  const h = makeHarness({ input: { draft: '写个登录页', attachmentIds: [], phase: 'plain', occurrences: [] } })
  await click(h.render())
  assert.equal(h.inputActions.setDraftCalls[0], '更强的提示词', 'the no-attachment path is unchanged')
  assert.equal(findNotice(h.getTree()).props['data-dsh-prompt-enhancer-notice'], 't:doneTip')
})

// ------------------------------------------------------------------- report
for (const line of results) console.log(line)
const failures = results.filter((line) => line.startsWith('FAIL')).length
console.log(`\n${results.length - failures}/${results.length} checks passed`)
if (failures > 0) process.exitCode = 1
