import { possessive } from '../domain/siteAnalysis'
import type { SiteProfile } from '../domain/siteProfile'
import type { WidgetConfig } from '../domain/websiteConfig'

/**
 * Greetings, thanks, goodbyes, "how are you" and "who are you". A site has no page about "hi", so searching it could
 * only end in the fixed "not enough information" reply. These get a short friendly reply instead, without an
 * embedding or a model call.
 *
 * Only a message that is nothing but small talk counts ("thanks, bye!", "hi, good evening! who are you?"). A greeting
 * followed by a question ("hi, where is your office?") is a question: the greeting is taken off before the search and
 * the answer starts by greeting back. The replies are fixed text (never model output), filled from the site's
 * settings.
 */

export type SmallTalk = 'greeting' | 'thanks' | 'goodbye' | 'wellbeing' | 'identity'

/** Which kind of small talk the whole message is, or null for anything else (including any real question). */
export function smallTalkOf(query: string): SmallTalk | null {
  const reading = readSmallTalk(query)
  return reading && !reading.question ? reading.kinds[0]! : null
}

const GREETING = String.raw`h+i+|hey+|hello+|helo|hiya|howdy|yo|namaste|namaskar|greetings|good (?:morning|afternoon|evening|day)|bonjour|bonsoir|salut|coucou|hallo|guten (?:morgen|tag|abend)|servus|moin|hola|buenas(?: tardes| noches)?|buenos d[ií]as`
const ACK = String.raw`(?:ok|okay|great|cool|awesome|perfect|nice) `

/** Phrases a small-talk message is made of, tried in order at the start of what is left of the message. */
const PHRASES: [SmallTalk, RegExp][] = [
  ['greeting', new RegExp(String.raw`^(?:${GREETING})(?: (?:there|all|everyone|team|bot|assistant|ji))?(?: |$)`, 'u')],
  [
    'wellbeing',
    /^(?:how (?:are|r) (?:you|u)(?: doing| today)?|how(?: s| is) it going|how do you do|how have you been|what s up|whats up|wassup|kaise ho|kaise hain(?: aap)?|kya haal hai)(?: |$)/u,
  ],
  [
    'identity',
    /^(?:who (?:are|r) (?:you|u)|what are you|are you (?:a |an )?(?:bot|robot|human|real|ai|person)|what can you do|what can you help(?: me)? with|what (?:is|s) your name|whats your name|introduce yourself|who am i (?:talking|speaking) (?:to|with)|aap kaun ho|tum kaun ho)(?: |$)/u,
  ],
  [
    'thanks',
    new RegExp(String.raw`^(?:${ACK})?(?:thank (?:you|u)|thanks?|thx|ty|tysm|cheers|merci(?: beaucoup)?|danke(?: sch[öo]n| sehr)?|vielen dank|gracias|muchas gracias|shukriya|dhanyavaad)(?: (?:a lot|so much|very much|again))?(?: |$)`, 'u'),
  ],
  [
    'goodbye',
    /^(?:(?:ok|okay) )?(?:bye+|bye bye|goodbye|good bye|good night|see (?:you|ya)(?: later| soon)?|talk (?:to you )?later|take care|have a (?:good|nice|great) (?:day|evening|one)|au revoir|tsch[üu]ss|auf wiedersehen|adi[óo]s|hasta luego)(?: |$)/u,
  ],
]

/** Lower case, punctuation and symbols as spaces ("Hi!!", "thanks 🙏", "¡hola!"), apostrophes dropped ("what's"). */
const normalise = (s: string) =>
  s
    .toLowerCase()
    .replace(/['’]/g, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * A message read as small talk: the kinds it is made of in order, the greeting the visitor used ("good evening"),
 * and, for a greeting followed by something else, that rest as the question (in the visitor's own words). Null when
 * the message isn't small talk at all.
 */
export type SmallTalkReading = { kinds: SmallTalk[]; greeting: string | null; question: string | null }

const MAX_SMALL_TALK_CHARS = 80
const OPENING_GREETING = new RegExp(String.raw`^\s*(?:${GREETING})(?:\s+(?:there|all|everyone|team|ji))?[\s,!.;:—–-]*`, 'iu')

export function readSmallTalk(query: string): SmallTalkReading | null {
  let text = normalise(query)
  if (!text) return null
  const kinds: SmallTalk[] = []
  let greeting: string | null = null
  while (text) {
    const hit = PHRASES.find(([, re]) => re.test(text))
    if (!hit) break
    const [kind, re] = hit
    const phrase = re.exec(text)![0].trim()
    if (kind === 'greeting' && !greeting) greeting = phrase
    if (!kinds.includes(kind)) kinds.push(kind)
    text = text.slice(phrase.length).trim()
  }
  if (kinds.length === 0) return null
  if (!text) return normalise(query).length <= MAX_SMALL_TALK_CHARS ? { kinds, greeting, question: null } : null
  // Something follows: a question after an opening greeting is still searched, without the greeting.
  if (kinds.length !== 1 || kinds[0] !== 'greeting') return null
  const rest = query.replace(OPENING_GREETING, '').trim()
  return rest && rest !== query.trim() && rest.split(/\s+/).length >= 2 ? { kinds, greeting, question: rest } : null
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** "a", "a or b", "a, b or c". */
function either(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`
}

/** How the visitor said hello, to say it back ("Good evening!"); "Hi!" for anything else. */
export function greetingBack(greeting: string | null): string {
  const g = greeting?.match(/^good (?:morning|afternoon|evening)/)?.[0]
  return g ? `${capitalise(g)}!` : 'Hi!'
}

/**
 * The reply to a small-talk message, built from the site's settings: a greeting back, how the assistant is, who it
 * is, and what it can help with (the site's help topics), or thanks and goodbye. A greeting alone answers with the
 * site's own welcome message when it has set one. Other widget languages get the fixed reply for the first kind.
 */
export function smallTalkAnswer(reading: Pick<SmallTalkReading, 'kinds' | 'greeting'>, profile: SiteProfile, welcomeMessage: string): string {
  const lang = profile.language.slice(0, 2).toLowerCase()
  const { kinds } = reading
  if (kinds.length === 1 && kinds[0] === 'greeting' && welcomeMessage && welcomeMessage !== DEFAULT_WELCOME) return welcomeMessage
  if (lang !== 'en') {
    const replies = REPLIES[lang as keyof typeof REPLIES] ?? REPLIES.en
    const first = kinds[0]!
    return replies[first === 'thanks' || first === 'goodbye' ? first : 'greeting']
  }
  const has = (k: SmallTalk) => kinds.includes(k)
  if (has('goodbye')) return `${has('thanks') ? "You're welcome! " : ''}Goodbye! Come back any time you have a question.`
  if (kinds.length === 1 && kinds[0] === 'thanks') return REPLIES.en.thanks
  const parts: string[] = []
  if (has('greeting')) parts.push(greetingBack(reading.greeting))
  if (has('thanks')) parts.push("You're welcome!")
  if (has('wellbeing')) parts.push("I'm doing well, thanks for asking!")
  parts.push(has('identity') ? `I'm ${profile.assistantName}, the AI assistant on ${possessive(profile.brandName)} website.` : `I'm ${profile.assistantName}.`)
  parts.push(
    profile.helpTopics.length
      ? `I can tell you about ${possessive(profile.brandName)} ${either(profile.helpTopics)}. What would you like to know?`
      : `I can answer your questions about ${profile.brandName}. What would you like to know?`,
  )
  return parts.join(' ')
}

type Replies = { greeting: string; thanks: string; goodbye: string }

const REPLIES: Record<'en' | 'fr' | 'de' | 'es', Replies> = {
  en: { greeting: 'Hi! Ask me a question about this website.', thanks: "You're welcome! Is there anything else you'd like to know?", goodbye: 'Goodbye! Come back any time you have a question.' },
  fr: { greeting: 'Bonjour ! Posez-moi une question sur ce site.', thanks: 'Avec plaisir ! Puis-je vous aider avec autre chose ?', goodbye: 'Au revoir ! Revenez quand vous voulez.' },
  de: { greeting: 'Hallo! Stellen Sie mir eine Frage zu dieser Website.', thanks: 'Gern geschehen! Kann ich sonst noch helfen?', goodbye: 'Auf Wiedersehen! Fragen Sie jederzeit wieder.' },
  es: { greeting: '¡Hola! Hazme una pregunta sobre este sitio.', thanks: '¡De nada! ¿Hay algo más que quieras saber?', goodbye: '¡Adiós! Vuelve cuando tengas otra pregunta.' },
}

const DEFAULT_WELCOME = 'Ask a question about this website.'

/**
 * The reply, in the widget's language (English for others). A greeting uses the website's welcome message when the
 * site has set its own, so each site greets visitors in its own words (dashboard → Integration); otherwise an English
 * greeting names the website ("…about the <brand> website.").
 */
export function smallTalkReply(kind: SmallTalk, widget: Pick<WidgetConfig, 'language' | 'welcomeMessage'>, siteName?: string | null): string {
  const lang = widget.language.slice(0, 2).toLowerCase()
  const replies = REPLIES[lang as keyof typeof REPLIES] ?? REPLIES.en
  if (kind === 'greeting' && widget.welcomeMessage && widget.welcomeMessage !== DEFAULT_WELCOME) return widget.welcomeMessage
  const name = siteName?.replace(/\s+/g, ' ').trim()
  if (kind === 'greeting' && replies === REPLIES.en && name) return `Hi! Ask me a question about the ${name} website.`
  return replies[kind === 'thanks' || kind === 'goodbye' ? kind : 'greeting']
}
