import { AISearch } from '../browser'
import { mountWidget, type WidgetHandle } from './ui'

/**
 * ai-search.js: the embeddable widget (PLAN_V2 §12). Configured by its own script tag:
 *
 *   <script src="https://<platform>/widget/v1/ai-search.js" data-site-key="rag_pk_…" async></script>
 *   <script src="https://<platform>/widget/v1/ai-search.js" data-token-url="/api/ai-search-token" async></script>
 *
 * Options: data-mode="inline" data-target="#search" (render into an element), data-language="fr", data-api (the
 * platform's address, when the script is served from elsewhere). In token mode the widget POSTs to data-token-url
 * (same-origin cookies only) for { accessToken, expiresAt } and renews it 60 s before it expires.
 */

declare const __VERSION__: string
declare global {
  interface Window {
    AISearch?: WidgetHandle & { version: string }
  }
}

// Only readable while the script first runs. A page element named "currentScript" (user HTML on the host page) can
// shadow document.currentScript and point the widget at another server, so the property is read through
// Document.prototype's own getter, which named elements can't shadow, and anything but a real <script> is ignored.
const current = Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript')?.get?.call(document) ?? document.currentScript
const script = current instanceof HTMLScriptElement ? current : null

/** A widget already running here, not just any value (an element with id="AISearch" also appears on window). */
const running = (v: unknown) => typeof v === 'object' && v !== null && typeof (v as { version?: unknown }).version === 'string' && typeof (v as { open?: unknown }).open === 'function'

function tokenFrom(url: string) {
  return async () => {
    const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`token route answered HTTP ${res.status}`)
    const body = (await res.json()) as { accessToken: string; expiresAt?: string }
    return { accessToken: body.accessToken, expiresAt: body.expiresAt }
  }
}

async function start(): Promise<void> {
  if (!script || running(window.AISearch)) return
  const d = script.dataset
  try {
    const baseUrl = d.api ?? new URL(script.src).origin
    const client = d.siteKey
      ? new AISearch({ baseUrl, siteKey: d.siteKey })
      : d.tokenUrl
        ? new AISearch({ baseUrl, getToken: tokenFrom(new URL(d.tokenUrl, location.href).href) })
        : null
    if (!client) throw new Error('add data-site-key (rag_pk_…) or data-token-url to the script tag')
    const config = await client.config()
    const handle = mountWidget(client, config, { mode: d.mode === 'inline' ? 'inline' : 'floating', target: d.target, language: d.language })
    if (handle) window.AISearch = { ...handle, version: __VERSION__ }
  } catch (err) {
    // Nothing is shown when the widget can't load (e.g. this origin isn't allowed); the page carries on.
    console.warn('[ai-search] not loaded:', err instanceof Error ? err.message : err)
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void start(), { once: true })
else void start()
