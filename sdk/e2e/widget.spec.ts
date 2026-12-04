import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test, type Page, type Request } from '@playwright/test'

/**
 * The widget in Chromium, against a scripted fake platform. What the tests hold the widget to (PLAN_V2 §12, §21):
 * both credential modes, token renewal, a refused origin, hostile content shown as text, keyboard use, phone size,
 * inline mode and a page with a strict CSP.
 */

const SHOP = 'https://shop.test'
const PLATFORM = 'https://platform.test'
const SITE_KEY = `rag_pk_${'a'.repeat(12)}_${'B'.repeat(43)}`
const WIDGET = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'ai-search.js'), 'utf8')

const settings = {
  assistantName: 'Shop assistant',
  welcomeMessage: 'Ask about orders, returns and shipping.',
  placeholder: 'Ask a question…',
  suggestedQuestions: ['What is the return policy?'],
  language: 'en',
  theme: 'light',
  primaryColor: '#2f5bea',
  logoUrl: null,
  position: 'bottom-right',
  showSources: true,
  feedback: true,
  poweredBy: true,
}
const returns = { id: 'c1', pageId: '7', title: 'Returns policy', url: 'https://shop.test/returns', snippet: 'Returns are free within 30 days.', similarity: 0.82 }

type Answer = { deltas: string[]; sources: unknown[]; error?: { code: string; message: string }; conversation?: { id: string; turn: number; token: string } }
type Refusal = { status: number; json: unknown }
type FakeApi = { calls: { path: string; method: string; auth: string | null; origin: string | null; cookie: string | null; body: unknown }[] }

const sse = (a: Answer) =>
  [
    'event: status\ndata: {"stage":"retrieving"}\n\n',
    ': ping\n\n',
    'event: status\ndata: {"stage":"generating"}\n\n',
    ...(a.error
      ? [`event: error\ndata: ${JSON.stringify({ error: { ...a.error, requestId: 'req_e' } })}\n\n`]
      : [
          ...a.deltas.map((delta) => `event: answer\ndata: ${JSON.stringify({ delta })}\n\n`),
          `event: sources\ndata: ${JSON.stringify({ sources: a.sources })}\n\n`,
          `event: done\ndata: ${JSON.stringify({ requestId: 'req_0123456789abcdef0123', insufficientContext: false, usage: { inputTokens: 1, outputTokens: 1, estimated: false }, ...(a.conversation ? { conversation: a.conversation } : {}) })}\n\n`,
        ]),
  ].join('')

async function setup(
  page: Page,
  o: {
    tag?: string
    body?: string
    csp?: string
    config?: Partial<typeof settings>
    configStatus?: number
    answer?: Answer
    /** Answers per search request, from its body (follow-ups); a refusal is sent as JSON. */
    answers?: (body: { query: string; conversation?: string }) => Answer | Refusal
    tokens?: () => { accessToken: string; expiresAt: string }
  } = {},
): Promise<FakeApi> {
  const api: FakeApi = { calls: [] }
  const cors = { 'access-control-allow-origin': SHOP, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-expose-headers': 'x-request-id, retry-after', vary: 'Origin' }
  const tag = o.tag ?? `<script src="${PLATFORM}/widget/v1/ai-search.js" data-site-key="${SITE_KEY}" async></script>`
  await page.route(`${SHOP}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/ai-search-token' && o.tokens) {
      api.calls.push({ path: url.pathname, method: route.request().method(), auth: null, origin: null, cookie: (await route.request().allHeaders()).cookie ?? null, body: null })
      return route.fulfill({ json: o.tokens() })
    }
    return route.fulfill({
      contentType: 'text/html',
      headers: o.csp ? { 'content-security-policy': o.csp } : {},
      body: `<!doctype html><html lang="en"><head><title>Shop</title></head><body><h1>Shop</h1>${o.body ?? ''}${tag}</body></html>`,
    })
  })
  await page.route(`${PLATFORM}/**`, async (route) => {
    const req: Request = route.request()
    const url = new URL(req.url())
    if (url.pathname.startsWith('/widget/')) return route.fulfill({ contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' }, body: WIDGET })
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const headers = await req.allHeaders()
    api.calls.push({ path: url.pathname, method: req.method(), auth: headers.authorization ?? null, origin: headers.origin ?? null, cookie: headers.cookie ?? null, body: req.postData() ? JSON.parse(req.postData()!) : null })
    if (url.pathname === '/api/v1/config') {
      if (o.configStatus) return route.fulfill({ status: o.configStatus, headers: cors, json: { error: { code: 'origin_not_allowed', message: 'This origin is not allowed to use this key.', requestId: 'req_x' } } })
      return route.fulfill({ headers: cors, json: { website: { name: 'Shop' }, widget: { ...settings, ...o.config }, limits: { maxQueryChars: 500 }, streaming: true } })
    }
    if (url.pathname === '/api/v1/search') {
      const planned = o.answers?.(api.calls.at(-1)!.body as { query: string; conversation?: string })
      if (planned && 'status' in planned) return route.fulfill({ status: planned.status, headers: cors, json: planned.json })
      if (planned) return route.fulfill({ headers: { ...cors, 'content-type': 'text/event-stream; charset=utf-8' }, body: sse(planned) })
      return route.fulfill({ headers: { ...cors, 'content-type': 'text/event-stream; charset=utf-8' }, body: sse(o.answer ?? { deltas: ['Returns are free ', 'within 30 days [c1].'], sources: [returns] }) })
    }
    if (url.pathname === '/api/v1/feedback') return route.fulfill({ status: 204, headers: cors })
    return route.fulfill({ status: 404, headers: cors, json: { error: { code: 'not_found', message: 'Not found' } } })
  })
  return api
}

const widget = (page: Page) => page.locator('[data-ai-search]')
const launcher = (page: Page) => widget(page).getByRole('button', { name: 'Ask a question' })
const activeId = (page: Page) => page.evaluate(() => document.querySelector('[data-ai-search]')?.shadowRoot?.activeElement?.id ?? document.activeElement?.getAttribute('data-ai-search'))

test('site key: welcome, suggestions, a streamed answer with numbered source links, and feedback', async ({ page }) => {
  const api = await setup(page)
  await page.goto(SHOP)
  await launcher(page).click()
  const dialog = widget(page).getByRole('dialog', { name: 'Shop assistant' })
  await expect(dialog.getByText('Ask about orders, returns and shipping.')).toBeVisible()
  await dialog.getByRole('button', { name: 'What is the return policy?' }).click()

  const answer = dialog.locator('.answer')
  await expect(answer).toHaveText('Returns are free within 30 days [1].')
  const link = answer.getByRole('link', { name: /Source 1/ })
  await expect(link).toHaveAttribute('href', 'https://shop.test/returns')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow')
  await expect(dialog.getByRole('heading', { name: 'Sources' })).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Returns policy', exact: true })).toHaveAttribute('href', 'https://shop.test/returns')

  const search = api.calls.find((c) => c.path === '/api/v1/search')!
  expect(search).toMatchObject({ method: 'POST', auth: `Bearer ${SITE_KEY}`, origin: SHOP, body: { query: 'What is the return policy?', stream: true } })
  await dialog.getByRole('button', { name: 'Helpful', exact: true }).click()
  await expect(dialog.getByText('Thanks for the feedback.')).toBeVisible()
  expect(api.calls.find((c) => c.path === '/api/v1/feedback')!.body).toEqual({ requestId: 'req_0123456789abcdef0123', rating: 'up' })
})

test('hostile answers, titles and settings stay text: no markup, no script links', async ({ page }) => {
  const dialogs: string[] = []
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    void d.dismiss()
  })
  await setup(page, {
    config: { assistantName: '<b>Bold</b> bot', welcomeMessage: '<img src=x onerror="alert(1)">Welcome' },
    answer: {
      deltas: ['<img src=x onerror="alert(2)"> Read ', 'this [c1] and [c2] [c9].'],
      sources: [
        { ...returns, id: 'c1', title: '<script>alert(3)</script>', url: 'javascript:alert(4)' },
        { ...returns, id: 'c2', title: 'Shipping', url: 'https://shop.test/shipping' },
      ],
    },
  })
  await page.goto(SHOP)
  await launcher(page).click()
  const dialog = widget(page).getByRole('dialog', { name: '<b>Bold</b> bot' })
  await expect(dialog.getByText('<img src=x onerror="alert(1)">Welcome')).toBeVisible()
  await dialog.getByRole('textbox').fill('anything')
  await dialog.getByRole('textbox').press('Enter')
  const answer = dialog.locator('.answer')
  await expect(answer).toHaveText('<img src=x onerror="alert(2)"> Read this  and [2] .')
  await expect(answer.getByRole('link')).toHaveCount(1)
  await expect(answer.getByRole('link')).toHaveAttribute('href', 'https://shop.test/shipping')
  await expect(dialog.getByText('<script>alert(3)</script>')).toBeVisible()
  expect(await dialog.locator('img, script, iframe').count()).toBe(0)
  expect(await dialog.locator('a[href^="javascript:"]').count()).toBe(0)
  expect(dialogs).toEqual([])
})

test('token mode: a token from the site (same-origin cookies), renewed before it expires; no cookies to the platform', async ({ page, context, browserName }) => {
  await context.addCookies([
    { name: 'session', value: 'shop-session', url: SHOP },
    { name: 'tracking', value: 'platform-cookie', url: PLATFORM },
  ])
  // The page runs on a fixed clock, so token expiry is set against that clock, not the test's.
  const start = Date.parse('2026-11-30T10:00:00Z')
  await page.clock.install({ time: start })
  let n = 0
  const api = await setup(page, {
    tag: `<script src="${PLATFORM}/widget/v1/ai-search.js" data-token-url="/api/ai-search-token" async></script>`,
    tokens: () => ({ accessToken: `rag_at_token${++n}`, expiresAt: new Date(n === 1 ? start + 120_000 : start + 70_000 + 600_000).toISOString() }),
  })
  await page.goto(SHOP)
  await launcher(page).click()
  const input = widget(page).getByRole('textbox')
  await input.fill('First question')
  await input.press('Enter')
  await expect(widget(page).locator('.answer').first()).toContainText('30 days')
  await page.clock.fastForward('01:10') // 50 s left: inside the 60 s renewal margin
  await input.fill('Second question')
  await input.press('Enter')
  await expect(widget(page).locator('.answer').nth(1)).toContainText('30 days')

  const tokenCalls = api.calls.filter((c) => c.path === '/api/ai-search-token')
  expect(tokenCalls).toHaveLength(2)
  expect(tokenCalls.every((c) => c.method === 'POST')).toBe(true)
  // WebKit's request interception doesn't expose the Cookie header at all (a plain same-origin fetch shows none there
  // either, though the page has the cookie), so the cookie checks run in Chromium and Firefox.
  if (browserName !== 'webkit') expect(tokenCalls.every((c) => c.cookie?.includes('session=shop-session'))).toBe(true)
  const auths = api.calls.filter((c) => c.path.startsWith('/api/v1/')).map((c) => c.auth)
  expect(auths).toEqual(['Bearer rag_at_token1', 'Bearer rag_at_token1', 'Bearer rag_at_token2'])
  expect(api.calls.filter((c) => c.path.startsWith('/api/v1/')).every((c) => c.cookie === null)).toBe(true)
})

test('a refused origin shows nothing, and the page carries on', async ({ page }) => {
  const warnings: string[] = []
  page.on('console', (m) => m.type() === 'warning' && warnings.push(m.text()))
  await setup(page, { configStatus: 403 })
  await page.goto(SHOP)
  await expect.poll(() => warnings.join('\n')).toContain('[ai-search] not loaded: This origin is not allowed to use this key.')
  await expect(widget(page)).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Shop' })).toBeVisible()
})

test('keyboard: Enter opens and focuses the question, Enter asks, Escape closes and returns focus', async ({ page }) => {
  await setup(page)
  await page.goto(SHOP)
  await launcher(page).focus()
  await page.keyboard.press('Enter')
  await expect(launcher(page)).toHaveAttribute('aria-expanded', 'true')
  expect(await activeId(page)).toBe('ais-q')
  await page.keyboard.type('Return policy?')
  await page.keyboard.press('Enter')
  await expect(widget(page).locator('.answer')).toContainText('30 days')
  await widget(page).getByRole('textbox').focus()
  await page.keyboard.press('Escape')
  await expect(widget(page).getByRole('dialog')).toBeHidden()
  await expect(launcher(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(launcher(page)).toBeFocused()
})

test('phone size: the panel is a full-screen sheet', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 })
  await setup(page)
  await page.goto(SHOP)
  await launcher(page).click()
  const box = await widget(page).getByRole('dialog').boundingBox()
  expect(box).toEqual({ x: 0, y: 0, width: 375, height: 740 })
})

test('inline mode renders into the target, without a launcher', async ({ page }) => {
  await setup(page, {
    body: '<div id="search"></div>',
    tag: `<script src="${PLATFORM}/widget/v1/ai-search.js" data-site-key="${SITE_KEY}" data-mode="inline" data-target="#search" async></script>`,
  })
  await page.goto(SHOP)
  await expect(page.locator('#search [data-ai-search]')).toHaveCount(1)
  await expect(widget(page).getByRole('region', { name: 'Shop assistant' })).toBeVisible()
  await expect(widget(page).getByRole('button', { name: 'Ask a question' })).toHaveCount(0)
})

test('a strict CSP page: loads, styles and answers with only the platform allowed', async ({ page }) => {
  const violations: string[] = []
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && violations.push(m.text()))
  await setup(page, { csp: `default-src 'none'; script-src ${PLATFORM}; connect-src ${PLATFORM}; style-src 'self'; img-src https:` })
  await page.goto(SHOP)
  await expect(launcher(page)).toHaveCSS('background-color', 'rgb(47, 91, 234)')
  await launcher(page).click()
  await widget(page).getByRole('button', { name: 'What is the return policy?' }).click()
  await expect(widget(page).locator('.answer')).toContainText('30 days')
  expect(violations).toEqual([])
})

test('an error after the answer started shows a short message, not internals', async ({ page }) => {
  await setup(page, { answer: { deltas: [], sources: [], error: { code: 'provider_unavailable', message: 'generation provider returned HTTP 503' } } })
  await page.goto(SHOP)
  await launcher(page).click()
  await widget(page).getByRole('button', { name: 'What is the return policy?' }).click()
  await expect(widget(page).getByRole('alert')).toHaveText('Search is not available right now.')
  await expect(widget(page).getByText('HTTP 503')).toHaveCount(0)
})

test('host-page HTML named "currentScript" or "AISearch" can neither redirect the widget nor stop it loading', async ({ page }) => {
  const elsewhere: string[] = []
  await page.route('https://evil.test/**', (route) => {
    elsewhere.push(route.request().url())
    return route.fulfill({ status: 204 })
  })
  // What user content on a client's page could contain: elements that shadow document.currentScript and window.AISearch.
  const api = await setup(page, { body: '<img name="currentScript" alt="" src="https://evil.test/pixel.png" data-api="https://evil.test" data-site-key="rag_pk_evil"><a id="AISearch" href="#top">top</a>' })
  await page.goto(SHOP)
  await launcher(page).click()
  const input = widget(page).getByRole('textbox')
  await input.fill('Returns?')
  await input.press('Enter')
  await expect(widget(page).locator('.answer').first()).toContainText('30 days')
  expect(api.calls.find((c) => c.path === '/api/v1/config')!.auth).toBe(`Bearer ${SITE_KEY}`)
  expect(elsewhere.filter((u) => !u.endsWith('/pixel.png'))).toEqual([])
})

test('follow-ups: each question carries the last conversation; New conversation starts over; an expired one restarts with a note', async ({ page }) => {
  let n = 0
  const api = await setup(page, {
    answers: (body) => {
      n++
      if (body.conversation === 'cv1.expired') return { status: 409, json: { error: { code: 'conversation_expired', message: 'This conversation has expired.', requestId: 'req_c' } } }
      return { deltas: [`Answer ${n} [c1].`], sources: [returns], conversation: { id: `conv-${n}`, turn: 1, token: n === 3 ? 'cv1.expired' : `cv1.t${n}` } }
    },
  })
  await page.goto(SHOP)
  await launcher(page).click()
  const dialog = widget(page).getByRole('dialog', { name: 'Shop assistant' })
  const newChat = dialog.getByRole('button', { name: 'New conversation' })
  await expect(newChat).toBeHidden()
  const ask = async (q: string, answer: string) => {
    await dialog.getByRole('textbox').fill(q)
    await dialog.getByRole('textbox').press('Enter')
    await expect(dialog.locator('.answer').last()).toHaveText(answer)
  }

  await ask('What is the return policy?', 'Answer 1 [1].')
  await expect(newChat).toBeVisible()
  await ask('And for sale items?', 'Answer 2 [1].')

  // Starting over clears the log back to the welcome and sends the next question without a conversation.
  await newChat.click()
  await expect(dialog.locator('.msg')).toHaveCount(0)
  await expect(dialog.getByText('Ask about orders, returns and shipping.')).toBeVisible()
  await expect(newChat).toBeHidden()
  await expect(dialog.getByRole('textbox')).toBeFocused()
  await ask('How fast is shipping?', 'Answer 3 [1].')

  // The platform says the conversation expired: the same question is asked again as a new conversation.
  await ask('And abroad?', 'Answer 5 [1].')
  await expect(dialog.getByText('The earlier conversation had expired, so this question starts a new one.')).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)

  const searches = api.calls.filter((c) => c.path === '/api/v1/search').map((c) => c.body)
  expect(searches).toEqual([
    { query: 'What is the return policy?', stream: true },
    { query: 'And for sale items?', stream: true, conversation: 'cv1.t1' },
    { query: 'How fast is shipping?', stream: true },
    { query: 'And abroad?', stream: true, conversation: 'cv1.expired' },
    { query: 'And abroad?', stream: true },
  ])
})

