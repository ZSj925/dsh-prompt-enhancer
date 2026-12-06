/**
 * dsh-prompt-enhancer — Client half.
 *
 * Adds a compact "增强提示词 / Enhance" control to the resident composer tool
 * row (`conversation.input.left`). Clicking it sends the current draft to the
 * Host half, receives one rewritten prompt, and writes it back into the same
 * composer as an ordinary draft edit — nothing is sent.
 *
 * Deliberate properties:
 *
 *   - The draft is read from the standard composer channel (`props.useInput`)
 *     and written back through `inputActions.setDraft`, so the editor's own
 *     undo history, the persisted draft, and the send button all stay in
 *     charge. The plugin never touches the DOM of the composer.
 *   - The rewrite is never auto-sent. The user reviews the result and presses
 *     Enter; the previous draft is kept in memory so "撤销 / Undo" restores it.
 *   - While a rewrite is in flight the button is disabled; the draft is not
 *     cleared, so a failure leaves the user exactly where they were.
 *   - Drafts carrying reference chips or a slash command are refused: their
 *     serialization belongs to the composer, and a lossy rewrite would silently
 *     drop a file reference or a command token.
 */

window.__ModuleLoader__.load({
  id: 'dsh-prompt-enhancer',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'prompt-enhancer'
    const SLOT = 'conversation.input.left'
    const ENTRY_ID = 'prompt-enhancer'
    const STYLE_ID = 'dsh-prompt-enhancer-style'
    const API = '/dsh-prompt/api'
    const NOTICE_MS = 6000
    const BUSY_PHASES = new Set(['adjudicating', 'submitting', 'sending'])

    const ZH = {
      button: '增强',
      idleTip: '把当前草稿改写成一个更强的提示词，改写结果回到输入框，你自己决定是否发送',
      busyTip: '正在增强，请稍候…',
      emptyTip: '先输入想增强的内容',
      lockedTip: '正在发送，请稍候…',
      claimedTip: '含命令或引用的草稿不能增强，请先清除',
      unchangedTip: '模型认为草稿已经足够清楚，没有改动',
      doneTip: '已增强，检查后按 Enter 发送',
      changedTip: '你在改写期间改动了草稿，结果已丢弃',
      failedTip: '增强失败，草稿未改动',
      undo: '撤销',
      undoTip: '恢复增强前的草稿',
      undone: '已恢复增强前的草稿',
      offline: '增强服务没有响应，请确认插件已启用',
      timeout: '增强超时，请稍后重试',
    }

    const EN = {
      button: 'Enhance',
      idleTip: 'Rewrite the current draft into a stronger prompt; the result returns to the composer and you decide whether to send it',
      busyTip: 'Enhancing, please wait…',
      emptyTip: 'Type what you want to enhance first',
      lockedTip: 'Sending, please wait…',
      claimedTip: 'Drafts with a command or reference cannot be enhanced; clear them first',
      unchangedTip: 'The model found the draft clear enough and changed nothing',
      doneTip: 'Enhanced — review it, then press Enter to send',
      changedTip: 'The draft changed during the rewrite, so the result was discarded',
      failedTip: 'Enhancement failed; the draft is unchanged',
      undo: 'Undo',
      undoTip: 'Restore the draft from before the enhancement',
      undone: 'Previous draft restored',
      offline: 'The enhancement service is not responding; check that the plugin is enabled',
      timeout: 'Enhancement timed out; try again shortly',
    }

    const NOOP_HOOK = () => undefined

    /** Deterministic test/automation hook: DOM attributes are the public contract. */
    const ATTR = {
      root: 'data-dsh-prompt-enhancer',
      state: 'data-dsh-prompt-enhancer-state',
      notice: 'data-dsh-prompt-enhancer-notice',
      tone: 'data-dsh-prompt-enhancer-tone',
    }

    /** Module-level plugin context; the slot component reads services lazily. */
    let appCtx = null

    const fill = (text, vars) =>
      String(text).replace(/\{(\w+)\}/g, (_, key) => String(vars[key] === undefined ? '' : vars[key]))

    function zhPreferred() {
      try {
        return String(navigator.language || '').toLowerCase().startsWith('zh')
      } catch {
        return true
      }
    }

    function translate(props) {
      if (typeof props.t === 'function') return props.t
      return (key, vars) => {
        const dict = zhPreferred() ? ZH : EN
        const text = dict[key] !== undefined ? dict[key] : EN[key] !== undefined ? EN[key] : key
        return vars === undefined ? text : fill(text, vars)
      }
    }

    function composerBusy(input) {
      return input !== undefined && input !== null && BUSY_PHASES.has(input.phase)
    }

    function draftOf(input) {
      return input !== undefined && input !== null && typeof input.draft === 'string' ? input.draft : ''
    }

    /** Drafts this control can serialize faithfully: plain text only. */
    function claimable(input) {
      if (input === undefined || input === null) return true
      const occurrences = Array.isArray(input.occurrences) ? input.occurrences.length : 0
      if (occurrences > 0) return false
      if (input.phase === 'claimed') return false
      return !draftOf(input).trimStart().startsWith('/')
    }

    function IconEnhance() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M8 1.7l1.42 3.06 3.06 1.42-3.06 1.42L8 10.66 6.58 7.6 3.52 6.18l3.06-1.42L8 1.7Z',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M12.1 10.3l.7 1.5 1.5.7-1.5.7-.7 1.5-.7-1.5-1.5-.7 1.5-.7.7-1.5Z',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinejoin: 'round',
        }),
      )
    }

    function PromptEnhancer(props) {
      const t = translate(props)
      const sessionId = props.sessionId
      const inputActions = props.inputActions
      const useInput = typeof props.useInput === 'function' ? props.useInput : NOOP_HOOK
      const input = useInput((state) => state)

      const [pending, setPending] = useState(false)
      const [notice, setNotice] = useState(null)
      const [previous, setPrevious] = useState(null)
      const mountedRef = useRef(true)
      const inflightRef = useRef(false)
      const inputRef = useRef(input)
      inputRef.current = input
      const controllerRef = useRef(null)

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (controllerRef.current !== null) controllerRef.current.abort()
        }
      }, [])

      useEffect(() => {
        if (notice === null) return undefined
        const timer = setTimeout(() => {
          if (mountedRef.current) setNotice(null)
        }, NOTICE_MS)
        return () => clearTimeout(timer)
      }, [notice])

      const busy = composerBusy(input)
      const draft = draftOf(input)
      const empty = draft.trim() === ''
      const serializable = claimable(input)
      const canRun = inputActions !== undefined && !pending && !busy && serializable && !empty

      let state = 'idle'
      if (pending) state = 'pending'
      else if (!canRun) state = 'disabled'

      let tip = t('idleTip')
      if (pending) tip = t('busyTip')
      else if (busy) tip = t('lockedTip')
      else if (!serializable) tip = t('claimedTip')
      else if (empty) tip = t('emptyTip')

      const pushNotice = (text, tone) => {
        if (mountedRef.current) setNotice({ text, tone: tone || 'info' })
      }

      const onRun = async () => {
        if (!canRun || inputActions === undefined) return
        if (inflightRef.current) return
        const snapshot = inputRef.current
        const source = draftOf(snapshot)
        if (source.trim() === '') return

        const controller = new AbortController()
        controllerRef.current = controller
        inflightRef.current = true
        setPending(true)
        setNotice(null)
        try {
          const response = await fetch(`${API}/enhance`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            cache: 'no-store',
            signal: controller.signal,
            body: JSON.stringify({
              text: source,
              sessionId: typeof sessionId === 'string' ? sessionId : undefined,
            }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!mountedRef.current) return
          if (!response.ok) {
            const message = typeof payload.error === 'string' && payload.error !== '' ? payload.error : t('failedTip')
            pushNotice(message, 'error')
            return
          }
          const enhanced = typeof payload.enhanced === 'string' ? payload.enhanced : ''
          if (enhanced.trim() === '') {
            pushNotice(t('failedTip'), 'error')
            return
          }
          if (payload.unchanged === true || enhanced === source) {
            pushNotice(t('unchangedTip'), 'info')
            return
          }
          // Only overwrite when the user has not typed something else meanwhile:
          // replacing a newer draft would silently discard their edit.
          const latest = inputRef.current
          if (draftOf(latest) !== source) {
            pushNotice(t('changedTip'), 'info')
            return
          }
          if (typeof inputActions.setDraft !== 'function') {
            pushNotice(t('failedTip'), 'error')
            return
          }
          inputActions.setDraft(enhanced)
          setPrevious(source)
          pushNotice(t('doneTip'), 'ok')
        } catch (error) {
          if (!mountedRef.current) return
          if (error !== null && typeof error === 'object' && error.name === 'AbortError') return
          const offline = error !== null && typeof error === 'object' && error.message === 'Failed to fetch'
          pushNotice(t(offline ? 'offline' : 'failedTip'), 'error')
        } finally {
          controllerRef.current = null
          inflightRef.current = false
          if (mountedRef.current) setPending(false)
        }
      }

      const onUndo = (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (previous === null || typeof inputActions?.setDraft !== 'function') return
        inputActions.setDraft(previous)
        setPrevious(null)
        pushNotice(t('undone'), 'info')
      }

      const label = t('button')
      const noticeElement =
        notice === null
          ? null
          : h(
              'span',
              {
                className: 'dsh-pe-notice',
                role: 'status',
                'aria-live': 'polite',
                title: notice.text,
                [ATTR.notice]: notice.text,
                [ATTR.tone]: notice.tone,
              },
              notice.text,
              previous === null
                ? null
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pe-undo',
                      title: t('undoTip'),
                      onClick: onUndo,
                    },
                    t('undo'),
                  ),
            )

      return h(
        'span',
        { className: 'dsh-pe-root', [ATTR.root]: 'root' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-pe-btn',
            title: tip,
            'aria-label': `${label} — ${tip}`,
            disabled: !canRun,
            'aria-busy': pending ? 'true' : 'false',
            [ATTR.root]: 'button',
            [ATTR.state]: state,
            onClick: (event) => {
              event.preventDefault()
              event.stopPropagation()
              void onRun()
            },
          },
          h(IconEnhance),
          h('span', { className: 'dsh-pe-label' }, label),
        ),
        noticeElement,
      )
    }

    const CSS = `
.dsh-pe-root{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.dsh-pe-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 8px;border-radius:8px;
  cursor:pointer;font:inherit;font-size:12px;line-height:1;white-space:nowrap;flex:none;
  border:1px solid var(--dsw-alias-border-l1);background:transparent;
  color:var(--dsw-alias-label-secondary);transition:background .12s,color .12s,border-color .12s}
.dsh-pe-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-pe-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-pe-btn:disabled{opacity:.45;cursor:default}
.dsh-pe-btn[data-dsh-prompt-enhancer-state="pending"]{border-color:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-brand-primary);background:transparent}
.dsh-pe-btn[data-dsh-prompt-enhancer-state="pending"] svg{animation:dsh-pe-spin 1.6s linear infinite}
.dsh-pe-label{font-size:12px;font-weight:500;letter-spacing:.01em}
.dsh-pe-notice{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:1.2;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px;color:var(--dsw-alias-label-tertiary)}
.dsh-pe-notice[data-dsh-prompt-enhancer-tone="ok"]{color:var(--dsw-alias-state-success-primary)}
.dsh-pe-notice[data-dsh-prompt-enhancer-tone="error"]{color:var(--dsw-alias-state-error-primary)}
.dsh-pe-undo{flex:none;border:none;background:transparent;padding:0 2px;font:inherit;font-size:11px;
  color:var(--dsw-alias-brand-primary);cursor:pointer;text-decoration:underline}
.dsh-pe-undo:hover{color:var(--dsw-alias-label-primary)}
@keyframes dsh-pe-spin{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.dsh-pe-btn svg{animation:none !important}}
`

    function installStyle() {
      if (typeof document === 'undefined') return () => {}
      const previous = document.getElementById(STYLE_ID)
      if (previous !== null) previous.remove()
      const tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.dataset.plugin = 'dsh-prompt-enhancer'
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        if (tag.parentNode !== null) tag.remove()
      }
    }

    function apply(ctx) {
      appCtx = ctx
      const t = ctx.locale.bind(NS)

      ctx.effect(installStyle, 'prompt-enhancer: styles')
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'prompt-enhancer: dictionaries')

      ctx.effect(
        () =>
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register(
              {
                name: SLOT,
                id: ENTRY_ID,
                order: 45,
                locale: NS,
                label: () => t('button'),
              },
              PromptEnhancer,
            ),
          ),
        'prompt-enhancer: composer control',
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
