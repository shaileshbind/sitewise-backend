import type { AISearch } from '../browser'
import { AISearchError, type PublicConfig, type SearchResult, type Source, type StreamHandlers } from '../types'
import { labelsFor, type Labels } from './i18n'
import { CSS } from './styles'

/**
 * The widget (PLAN_V2 §12). Rendering rules, which are its security model:
 * - Everything from the API (answer, titles, snippets, settings) is inserted as text, never as HTML.
 * - [cN] markers become numbered links only for cited sources, only to their http(s) URL, with
 *   rel="noopener noreferrer nofollow". Unknown markers are dropped.
 * - A shadow root keeps the page's CSS out and ours in. No cookies, no storage; tokens live in the SDK's memory, and
 *   the conversation token (follow-up questions, ADR-065) in this widget's: a page reload starts a new conversation.
 */

export type MountOptions = { mode: 'floating' | 'inline'; target?: string; language?: string }
export type WidgetHandle = { open(): void; close(): void; ask(question: string): void }

const HEX = /^#[0-9a-fA-F]{6}$/

type Props = { class?: string; text?: string; attrs?: Record<string, string> }
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, children: Node[] = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props.class) node.className = props.class
  if (props.text !== undefined) node.textContent = props.text
  for (const [k, v] of Object.entries(props.attrs ?? {})) node.setAttribute(k, v)
  for (const c of children) node.appendChild(c)
  return node
}

/** An http(s) URL, or null: no javascript:, data: or relative links ever become clickable. */
export function safeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

/** The answer as text, with each [cN] marker of a cited http(s) source turned into a numbered link. */
export function renderAnswer(container: HTMLElement, text: string, sources: Source[]): void {
  container.textContent = ''
  const byId = new Map(sources.map((s) => [s.id.toLowerCase(), s]))
  for (const part of text.split(/(\[c\d{1,3}\])/i)) {
    const marker = /^\[(c\d{1,3})\]$/i.exec(part)
    if (!marker) {
      if (part) container.appendChild(document.createTextNode(part))
      continue
    }
    const source = byId.get(marker[1]!.toLowerCase())
    const href = source ? safeHttpUrl(source.url) : null
    if (!source || !href) continue
    const n = marker[1]!.slice(1)
    container.appendChild(el('a', { text: `[${n}]`, attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow', 'aria-label': `Source ${n}: ${source.title ?? href}` } }))
  }
}

const plain = (text: string) => text.replace(/\s*\[c\d{1,3}\]/gi, '').trim()

function chatIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z')
  svg.appendChild(path)
  return svg
}

function applyStyles(root: ShadowRoot): void {
  try {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(CSS)
    root.adoptedStyleSheets = [sheet]
  } catch {
    root.appendChild(el('style', { text: CSS }))
  }
}

function messageFor(err: unknown, l: Labels): string {
  if (!(err instanceof AISearchError)) return l.error
  if (err.code === 'rate_limited' || err.code === 'quota_exceeded') return l.busy
  if (['unauthorized', 'origin_not_allowed', 'client_inactive', 'forbidden', 'token_error', 'provider_unavailable'].includes(err.code)) return l.unavailable
  return l.error
}

export function mountWidget(client: AISearch, config: PublicConfig, o: MountOptions): WidgetHandle | null {
  const w = config.widget
  const l = labelsFor(o.language ?? w.language)
  const inline = o.mode === 'inline' || w.position === 'inline'
  const target = inline ? (o.target ? document.querySelector(o.target) : null) : document.body
  if (!target) {
    console.warn('[ai-search] inline mode needs data-target pointing at an element on the page')
    return null
  }

  const host = el('div', { attrs: { 'data-ai-search': '', 'data-theme': w.theme, 'data-position': inline ? 'inline' : w.position, lang: o.language ?? w.language } })
  host.style.setProperty('--ais-primary', HEX.test(w.primaryColor) ? w.primaryColor : '#2f5bea')
  const root = host.attachShadow({ mode: 'open' })
  applyStyles(root)

  const titleId = 'ais-title'
  const panel = el('section', { class: `panel ${inline ? 'inline' : 'floating'}`, attrs: { id: 'ais-panel', role: inline ? 'region' : 'dialog', 'aria-labelledby': titleId } })
  const header = el('header')
  const logo = w.logoUrl && w.logoUrl.startsWith('https://') ? safeHttpUrl(w.logoUrl) : null
  if (logo) header.appendChild(el('img', { attrs: { src: logo, alt: '', referrerpolicy: 'no-referrer' } }))
  header.appendChild(el('h2', { text: w.assistantName, attrs: { id: titleId } }))
  // Shown once there is a conversation to leave.
  const newChat = el('button', { class: 'new', text: l.newChat, attrs: { type: 'button' } })
  newChat.hidden = true
  header.appendChild(newChat)
  const log = el('div', { class: 'log', attrs: { role: 'log', 'aria-live': 'polite' } })
  const input = el('input', { attrs: { id: 'ais-q', type: 'text', autocomplete: 'off', maxlength: String(config.limits.maxQueryChars), placeholder: w.placeholder } })
  const send = el('button', { class: 'send', text: l.send, attrs: { type: 'submit' } })
  const form = el('form', {}, [el('label', { class: 'sr-only', text: l.question, attrs: { for: 'ais-q' } }), input, send])
  panel.append(header, log, form)
  if (w.poweredBy) panel.appendChild(el('p', { class: 'powered', text: l.powered }))

  let launcher: HTMLButtonElement | null = null
  const open = () => {
    if (!launcher) return input.focus()
    panel.hidden = false
    launcher.setAttribute('aria-expanded', 'true')
    input.focus()
  }
  const close = () => {
    if (!launcher) return
    panel.hidden = true
    launcher.setAttribute('aria-expanded', 'false')
    launcher.focus()
  }
  if (!inline) {
    launcher = el('button', { class: 'launcher', attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'ais-panel', 'aria-label': l.open } }, [chatIcon(), el('span', { text: l.open })])
    launcher.addEventListener('click', () => (panel.hidden ? open() : close()))
    const closeButton = el('button', { class: 'close', text: '×', attrs: { type: 'button', 'aria-label': l.close } })
    closeButton.addEventListener('click', close)
    header.appendChild(closeButton)
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    })
    panel.hidden = true
    root.append(launcher, panel)
  } else root.appendChild(panel)

  /** The log as a new conversation shows it: the welcome and the suggested questions. */
  function resetLog(): void {
    log.textContent = ''
    log.appendChild(el('p', { class: 'welcome', text: w.welcomeMessage }))
    if (!w.suggestedQuestions.length) return
    const box = el('div', { class: 'suggestions' })
    for (const q of w.suggestedQuestions) {
      const b = el('button', { text: q, attrs: { type: 'button' } })
      b.addEventListener('click', () => ask(q))
      box.appendChild(b)
    }
    log.appendChild(box)
  }
  resetLog()

  // The previous answer's conversation token: the next question is asked as its follow-up.
  let conversation: string | null = null
  newChat.addEventListener('click', () => {
    if (busy) return
    conversation = null
    newChat.hidden = true
    resetLog()
    input.focus()
  })

  let busy = false
  async function ask(question: string): Promise<void> {
    const q = question.trim().slice(0, config.limits.maxQueryChars)
    if (!q || busy) return
    busy = true
    send.disabled = true
    input.value = ''
    log.appendChild(el('div', { class: 'msg user', text: q }))
    const status = el('p', { class: 'status', text: l.searching })
    const answer = el('p', { class: 'answer' })
    const bubble = el('div', { class: 'msg bot', attrs: { 'aria-busy': 'true' } }, [status, answer])
    log.appendChild(bubble)
    log.scrollTop = log.scrollHeight
    const handlers: StreamHandlers = {
      onStatus: (stage) => (status.textContent = stage === 'generating' ? l.writing : l.searching),
      onDelta: (_d, soFar) => {
        status.hidden = true
        answer.textContent = soFar
        log.scrollTop = log.scrollHeight
      },
    }
    try {
      let r: SearchResult
      try {
        r = await client.searchStream(q, handlers, conversation ? { conversation } : {})
      } catch (err) {
        // The conversation expired (30 minutes without a question): ask again as a new one, and say so.
        if (!(err instanceof AISearchError && err.code === 'conversation_expired' && conversation)) throw err
        conversation = null
        bubble.insertBefore(el('p', { class: 'note', text: l.restarted }), status)
        r = await client.searchStream(q, handlers)
      }
      conversation = r.conversation?.token ?? null
      newChat.hidden = !conversation
      status.hidden = true
      renderAnswer(answer, r.answer, r.sources)
      if (w.showSources && r.sources.length) {
        const list = el('ol')
        for (const s of r.sources) {
          const href = safeHttpUrl(s.url)
          const label = s.title || s.url
          list.appendChild(el('li', {}, [href ? el('a', { text: label, attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow' } }) : el('span', { text: label }), el('p', { text: s.snippet })]))
        }
        bubble.appendChild(el('div', { class: 'sources' }, [el('h3', { text: l.sources }), list]))
      }
      bubble.appendChild(actions(r.requestId, plain(r.answer)))
    } catch (err) {
      status.hidden = true
      answer.remove()
      bubble.appendChild(el('p', { class: 'error', text: messageFor(err, l), attrs: { role: 'alert' } }))
    } finally {
      bubble.removeAttribute('aria-busy')
      busy = false
      send.disabled = false
      log.scrollTop = log.scrollHeight
    }
  }

  function actions(requestId: string, text: string): HTMLElement {
    const bar = el('div', { class: 'actions' })
    const copy = el('button', { text: l.copy, attrs: { type: 'button' } })
    copy.addEventListener('click', () => {
      navigator.clipboard?.writeText(text).then(
        () => (copy.textContent = l.copied),
        () => undefined,
      )
    })
    bar.appendChild(copy)
    if (w.feedback) {
      const note = el('span', { attrs: { role: 'status' } })
      const rate = (rating: 'up' | 'down', b: HTMLButtonElement) => () => {
        up.disabled = down.disabled = true
        b.setAttribute('aria-pressed', 'true')
        client.feedback(requestId, rating).then(
          () => (note.textContent = l.thanks),
          () => (up.disabled = down.disabled = false),
        )
      }
      const up = el('button', { text: '👍', attrs: { type: 'button', 'aria-label': l.helpful, 'aria-pressed': 'false' } })
      const down = el('button', { text: '👎', attrs: { type: 'button', 'aria-label': l.notHelpful, 'aria-pressed': 'false' } })
      up.addEventListener('click', rate('up', up))
      down.addEventListener('click', rate('down', down))
      bar.append(up, down, note)
    }
    return bar
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    void ask(input.value)
  })

  target.appendChild(host)
  return { open, close, ask: (q) => void ask(q) }
}
