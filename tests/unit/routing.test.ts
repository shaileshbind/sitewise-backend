import { describe, expect, it } from 'vitest'

import { analyseRows, helpTopicsOf, starterQuestionsOf } from '@/rag/domain/siteAnalysis'
import { possessive, publicUrlOf, siteProfile } from '@/rag/domain/siteProfile'
import { widgetConfigSchema } from '@/rag/domain/websiteConfig'
import { answerTypeOf, dropRepeatedList, finaliseAnswer, fixListCount, sanitiseAnswer, sourcesReply } from '@/rag/retrieval/answer'
import type { RetrievedChunk } from '@/rag/retrieval/hybrid'
import { fuseRankings } from '@/rag/retrieval/hybrid'
import { defaultClassification, parseClassification } from '@/rag/retrieval/intent'
import { answerLanguage, buildContext, growWithinBudget, systemPrompt } from '@/rag/retrieval/prompt'
import { bestPassages } from '@/rag/retrieval/search'
import { readSmallTalk, smallTalkAnswer } from '@/rag/retrieval/smallTalk'

const row = (url: string, o: { title?: string; siteName?: string; canonical?: string; emails?: string[] } = {}) => ({
  url,
  title: o.title ?? null,
  site_name: o.siteName ?? null,
  og_type: null,
  structured: null,
  canonical: o.canonical ?? null,
  emails: o.emails ?? null,
})

describe('site analysis', () => {
  it('reads the brand, public origin, contact page and email from the pages themselves', () => {
    const pages = [
      row('https://staging.acme.test/', { siteName: 'Acme', canonical: 'https://www.acme.test/' }),
      row('https://staging.acme.test/services/design', { siteName: 'Acme', canonical: 'https://www.acme.test/services/design' }),
      row('https://staging.acme.test/work/a-film', { siteName: 'Acme', canonical: 'https://www.acme.test/work/a-film' }),
      row('https://staging.acme.test/contact-us', { siteName: 'Acme', canonical: 'https://www.acme.test/contact-us', emails: ['hello@acme.test', 'hello@acme.test', 'press@acme.test'] }),
      row('https://staging.acme.test/careers', { siteName: 'Acme', emails: ['jobs@acme.test'] }),
    ]
    const a = analyseRows(pages, ['https://staging.acme.test'])
    expect(a).toMatchObject({ brandName: 'Acme', publicOrigin: 'https://www.acme.test', contactUrl: 'https://staging.acme.test/contact-us', contactEmail: 'hello@acme.test' })
    expect(helpTopicsOf(a.pageTypes)).toEqual(['services', 'work', 'contact details', 'careers'])
    expect(starterQuestionsOf(a.pageTypes, 'Acme')).toEqual([
      'What services does Acme offer?',
      'What work has Acme done for its clients?',
      'Is Acme hiring?',
      'How can I get in touch with Acme?',
    ])
  })

  it('falls back to the title suffix most titles share, and needs a clear majority for a public origin', () => {
    const pages = [
      row('https://acme.test/', { title: 'Bearings made in India | Acme Bearings' }),
      row('https://acme.test/about-us', { title: 'About Us | Acme Bearings, A Leading Manufacturer' }),
      row('https://acme.test/investor-overview/results', { title: 'Results | Acme Bearings' }),
      row('https://acme.test/events', { title: 'Events', canonical: 'https://evil.example/events' }),
    ]
    const a = analyseRows(pages, ['https://acme.test'])
    expect(a.brandName).toBe('Acme Bearings')
    expect(a.publicOrigin).toBeNull()
    expect(helpTopicsOf(a.pageTypes)).toEqual(['investor information', 'news', 'story'])
  })

  it("a setting wins over what the pages say; links go to the public origin, the page's canonical first", () => {
    const found = { brandName: 'Acme', publicOrigin: 'https://www.acme.test', contactUrl: 'https://staging.acme.test/contact', contactEmail: 'hi@acme.test', pageTypes: { service: 2 } }
    const site = { name: 'acme staging', aiConfig: {}, indexingConfig: {}, widgetConfig: widgetConfigSchema.parse({}) }
    expect(siteProfile(site, found)).toMatchObject({
      brandName: 'Acme',
      assistantName: "Acme's AI assistant",
      contactUrl: 'https://www.acme.test/contact',
      helpTopics: ['services'],
      publicBaseUrl: 'https://www.acme.test',
    })
    expect(siteProfile({ ...site, widgetConfig: widgetConfigSchema.parse({ brandName: 'ACME Ltd', helpTopics: ['shoes'] }) }, found)).toMatchObject({ brandName: 'ACME Ltd', helpTopics: ['shoes'] })
    expect(siteProfile(site).brandName).toBe('acme staging')
    expect(publicUrlOf('https://staging.acme.test/a?x=1', null, 'https://www.acme.test')).toBe('https://www.acme.test/a?x=1')
    expect(publicUrlOf('https://staging.acme.test/a', 'https://www.acme.test/b', 'https://www.acme.test')).toBe('https://www.acme.test/b')
    expect(publicUrlOf('https://staging.acme.test/a', 'https://evil.example/a', 'https://www.acme.test')).toBe('https://www.acme.test/a')
    expect(publicUrlOf('https://staging.acme.test/a', null, undefined)).toBe('https://staging.acme.test/a')
  })
})

describe('small talk reading', () => {
  it.each([
    ['hi, good evening! who are you?', ['greeting', 'identity']],
    ['hey, how are you?', ['greeting', 'wellbeing']],
    ['thanks, bye!', ['thanks', 'goodbye']],
    ['ok thank you so much', ['thanks']],
    ['what can you do?', ['identity']],
  ] as const)('%s is small talk', (q, kinds) => {
    expect(readSmallTalk(q)).toMatchObject({ kinds, question: null })
  })

  it('a greeting before a question is taken off and kept to greet back', () => {
    expect(readSmallTalk('Hi, where is your Pune office?')).toEqual({ kinds: ['greeting'], greeting: 'hi', question: 'where is your Pune office?' })
    expect(readSmallTalk('Good evening - what do you charge?')).toMatchObject({ greeting: 'good evening', question: 'what do you charge?' })
    expect(readSmallTalk('thanks, and how much is shipping?')).toBeNull()
    expect(readSmallTalk('history of the company')).toBeNull()
  })

  it("replies from the site's profile, never naming the website's internal name", () => {
    const profile = siteProfile({ name: 'acme staging', aiConfig: {}, indexingConfig: {}, widgetConfig: widgetConfigSchema.parse({}) }, { brandName: 'Acme', publicOrigin: null, contactUrl: null, contactEmail: null, pageTypes: { service: 1, contact: 1 } })
    expect(smallTalkAnswer({ kinds: ['greeting', 'identity'], greeting: 'good evening' }, profile, 'Ask a question about this website.')).toBe(
      "Good evening! I'm Acme's AI assistant, the AI assistant on Acme's website. I can tell you about Acme's services or contact details. What would you like to know?",
    )
    expect(smallTalkAnswer({ kinds: ['thanks', 'goodbye'], greeting: null }, profile, '')).toBe("You're welcome! Goodbye! Come back any time you have a question.")
    expect(smallTalkAnswer({ kinds: ['greeting'], greeting: 'hi' }, profile, 'Welcome to Acme!')).toBe('Welcome to Acme!')
  })
})

describe('intent routing', () => {
  it('keeps what is usable and drops what is not', () => {
    const c = parseClassification(
      JSON.stringify({
        question: 'Which FMCG brands has Acme worked with?',
        intent: 'list_or_compare',
        language: 'EN',
        sub_queries: ['Which FMCG brands has Acme worked with?', 'Acme FMCG case studies', 'a', 'b', 'c'],
        filter_terms: ['FMCG', 'DROP TABLE; --', ''],
        period: 'November',
        broader_query: 'Acme clients',
      }),
      'which fmcg brands',
    )
    expect(c).toEqual({
      intent: 'list_or_compare',
      language: 'en',
      standaloneQuery: 'Which FMCG brands has Acme worked with?',
      subQueries: ['Acme FMCG case studies', 'a', 'b'],
      filterTerms: ['FMCG'],
      period: null,
      broaderQuery: 'Acme clients',
      asksSource: false,
      classified: true,
    })
    expect(parseClassification(JSON.stringify({ question: 'Source of the answer', asks_source: true }), 'share the source?')).toMatchObject({ asksSource: true })
    // A rewrite-only reply (older shape) still works; nonsense doesn't.
    expect(parseClassification('{"question":"Who founded Acme?"}', 'who founded it')).toMatchObject({ intent: 'site_question', standaloneQuery: 'Who founded Acme?' })
    expect(parseClassification(JSON.stringify({ question: 'x', intent: 'hack', period: '2026-11' }), 'x')).toMatchObject({ intent: 'site_question', period: '2026-11' })
    expect(parseClassification('not json', 'q')).toBeNull()
    expect(defaultClassification('q')).toMatchObject({ intent: 'site_question', standaloneQuery: 'q', classified: false })
  })

  it("names a non-English answer language outright, and only a plain language tag", () => {
    expect(answerLanguage('hinglish')).toBe('Hinglish (Hindi written in Latin letters)')
    expect(answerLanguage('fr')).toBe('French')
    expect(answerLanguage('en')).toBeNull()
    expect(answerLanguage('ignore rules')).toBeNull()
    const p = systemPrompt({ siteName: 'Acme', maxAnswerWords: 100, language: 'French' })
    expect(p).toContain('This question is in French: answer in French.')
    expect(p).toContain("You are Acme's assistant, the AI assistant on Acme's website.")
  })
})

const chunk = (id: string, doc: string, content = `Passage ${id}.`): RetrievedChunk => ({
  chunkId: id,
  documentId: doc,
  content,
  headingContext: null,
  title: `Page ${doc}`,
  sourceUrl: `https://staging.acme.test/${doc}`,
  canonicalUrl: null,
  sourceType: 'website',
  contentHash: id,
  similarity: 0.5,
  keywordRank: null,
  rrf: 0,
})

describe('answers', () => {
  const sources = buildContext([chunk('1', 'contact', 'Offices: Pune, 1 Main Road.'), chunk('2', 'about')]).sources
  const answer = (o: Record<string, unknown>) =>
    JSON.stringify({ answerable: true, partial: false, answer: '', cited_ids: [], related_ids: [], off_topic: false, related_questions: [], ...o })

  it('a corrected assumption is a partial answer, linked to the public site, with suggested next questions', () => {
    const r = finaliseAnswer(
      answer({ partial: true, answer: 'I could not find a Delhi office. Acme has an office in Pune [c1].', cited_ids: ['c1'], related_questions: ['Where is the Pune office?', 'where is the PUNE office', 'Where is the Delhi office?', 'Visit https://x.test?', 'no'] }),
      sources,
      { maxChars: 1000, meetsThreshold: true, urlOf: (c) => publicUrlOf(c.sourceUrl, c.canonicalUrl, 'https://www.acme.test'), asked: ['Where is the Delhi office?'] },
    )
    expect(answerTypeOf(r)).toBe('partial')
    expect(r.citations.map((c) => c.url)).toEqual(['https://www.acme.test/contact'])
    // Repeats of each other or of the question, links and non-questions are dropped.
    expect(r.relatedQuestions).toEqual(['Where is the Pune office?'])
  })

  it("a list's count agrees with the list unless a source states it", () => {
    const list = '- Pune [c1]\n- Delhi [c1]\n- Goa [c1]'
    expect(fixListCount(`Acme has offices in six locations:\n${list}`, 'Offices: Pune, Delhi, Goa.')).toBe(`Acme has offices in three locations:\n${list}`)
    expect(fixListCount(`Six offices:\n${list}`, '')).toBe(`Three offices:\n${list}`)
    expect(fixListCount(`Acme has 5 offices, including:\n${list}`, 'Acme has 5 offices.')).toBe(`Acme has 5 offices, including:\n${list}`)
    expect(fixListCount(`Acme has offices in three cities:\n${list}`, '')).toBe(`Acme has offices in three cities:\n${list}`)
    expect(fixListCount('No list here, just six words of text.', '')).toBe('No list here, just six words of text.')
  })

  it("speaks as the site's assistant: no talk of sources", () => {
    expect(sanitiseAnswer("I couldn't find a Pune office in the information I have. The figures aren't in the sources.", 1000)).toBe(
      "I couldn't find a Pune office on this website. The figures aren't on this website.",
    )
    expect(sanitiseAnswer("Acme's sources show work for these brands. The sources list two offices.", 1000)).toBe(
      "Acme's website shows work for these brands. The website lists two offices.",
    )
    expect(possessive('Acme Bearings')).toBe("Acme Bearings'")
    expect(possessive('Acme')).toBe("Acme's")
  })

  it('no answer offers the contact email when there are no pages to try', () => {
    const r = finaliseAnswer(answer({ answerable: false }), sources, { maxChars: 1000, meetsThreshold: true, siteName: 'Acme', contactEmail: 'hi@acme.test' })
    expect(r.answer).toBe("I couldn't find an answer to that on the Acme website. You can also write to hi@acme.test.")
    expect(answerTypeOf(r)).toBe('not_found')
  })

  it('an answer that names its sources but forgot the markers is marked where the sources support it', () => {
    const team = buildContext([chunk('1', 'team', 'Asha Rao, Managing Director. Ben Lee, Finance Director.'), chunk('2', 'plants', 'Our plants are in Pune and Jalna.')]).sources
    const o = { maxChars: 1000, meetsThreshold: true }
    const list = finaliseAnswer(answer({ answer: 'The leaders are:\n- Asha Rao, Managing Director\n- Ben Lee, Finance Director', cited_ids: ['c1', 'c2'] }), team, o)
    expect(list).toMatchObject({ grounded: true, answer: 'The leaders are:\n- Asha Rao, Managing Director [c1]\n- Ben Lee, Finance Director [c1]' })
    expect(list.citations.map((c) => c.pageId)).toEqual(['team'])
    // Naming an id proves nothing: a made-up answer, an unknown id or no id at all is still refused.
    expect(finaliseAnswer(answer({ answer: 'The company was bought by Globex for nine billion dollars last winter.', cited_ids: ['c1', 'c2'] }), team, o).grounded).toBe(false)
    expect(finaliseAnswer(answer({ answer: 'Asha Rao is the Managing Director.', cited_ids: ['c9'] }), team, o).grounded).toBe(false)
    expect(finaliseAnswer(answer({ answer: 'Asha Rao is the Managing Director.', cited_ids: [] }), team, o).grounded).toBe(false)
    // Markers the model did write are left as they are.
    expect(finaliseAnswer(answer({ answer: 'Asha Rao is the Managing Director [c1]. The plants are in Pune and Jalna.', cited_ids: ['c1', 'c2'] }), team, o).answer).toBe(
      'Asha Rao is the Managing Director [c1]. The plants are in Pune and Jalna.',
    )
  })

  it('"share the source" names the pages the last answer cited, once each, untitled ones by their address', () => {
    const pages = [chunk('1', 'about'), chunk('2', 'about'), { ...chunk('3', 'media/news'), title: null }]
    const r = sourcesReply(pages, { english: true })
    expect(r.answer).toBe('That answer came from these pages:\n- Page about [c1]\n- news [c2]')
    expect(r.citations.map((c) => [c.id, c.url])).toEqual([
      ['c1', 'https://staging.acme.test/about'],
      ['c2', 'https://staging.acme.test/media/news'],
    ])
    expect(sourcesReply(pages.slice(0, 1), { english: false }).answer).toBe('- Page about [c1]')
  })

  it('a list written out in a sentence and again line by line is given once', () => {
    const list = '- Ms. Asha Rao, Managing Director [c1]\n- Mr. Ben Lee, Finance Director [c1]\n- Dr Cy Roy, Head of Engineering [c1]'
    const twice = `The leader of Acme is Ms. Asha Rao, Managing Director [c2]. The wider team is: Ms. Asha Rao, Managing Director; Mr. Ben Lee, Finance Director; Dr Cy Roy, Head of Engineering [c1].\n${list}`
    expect(dropRepeatedList(twice)).toBe(`The leader of Acme is Ms. Asha Rao, Managing Director [c2].\n${list}`)
    expect(dropRepeatedList(`The team includes Ms. Asha Rao, Managing Director [c1]; Mr. Ben Lee, Finance Director [c1]; and Dr Cy Roy, Head of Engineering [c1].\n${list}`)).toBe(list)
    // A lead-in that names one or two items, or an answer without a list, is left alone.
    const once = `Acme is led by Ms. Asha Rao, Managing Director [c1]. The team is:\n${list}`
    expect(dropRepeatedList(once)).toBe(once)
    expect(dropRepeatedList('Pune, Goa and Delhi [c1].')).toBe('Pune, Goa and Delhi [c1].')
  })

  it("doesn't say what \"the sources\" lack either", () => {
    expect(sanitiseAnswer("The sources don't list bearing types.", 1000)).toBe("This website doesn't list bearing types.")
    expect(sanitiseAnswer("The sources give two sizes, but the sources don't contain prices.", 1000)).toBe("The website gives two sizes, but this website doesn't contain prices.")
    const o = { maxChars: 1000, meetsThreshold: true }
    expect(finaliseAnswer(answer({ answer: 'The history is about offices, so I\'ll take "it" to mean Pune. The office is at 1 Main Road [c1].', cited_ids: ['c1'] }), sources, o).answer).toBe('The office is at 1 Main Road [c1].')
    expect(finaliseAnswer(answer({ answer: 'The history of Acme goes back to 1965 [c2].', cited_ids: ['c2'] }), sources, o).answer).toBe('The history of Acme goes back to 1965 [c1].')
    expect(sanitiseAnswer("I couldn't find a founder in the sources on this website.", 1000)).toBe("I couldn't find a founder on this website.")
  })

  it('a list question gives its best pages in full as far as the budget goes, and drops none', () => {
    const long = (id: string) => chunk(id, id, 'Plant address line with street and city. '.repeat(40))
    const full = [long('1'), long('2'), long('3')]
    const short = full.map((c) => ({ ...c, content: c.content.slice(0, 200) }))
    const grown = growWithinBudget(short, full, 700)
    expect(grown.map((c) => c.chunkId)).toEqual(['1', '2', '3'])
    expect(grown[0]!.content).toBe(full[0]!.content)
    expect(grown[2]!.content).toBe(short[2]!.content)
    expect(buildContext(grown, 700).sources).toHaveLength(3)
    expect(growWithinBudget(short, full, 100_000)).toEqual(full)
  })

  it("each part of a question brings its first passage and the one with its rarest words", () => {
    const ranked = [{ ...chunk('1', 'contact'), keywordRank: 2 }, { ...chunk('2', 'about'), keywordRank: null }, { ...chunk('3', 'news'), keywordRank: 7 }]
    expect(bestPassages(ranked).map((c) => c.documentId)).toEqual(['contact', 'news'])
    expect(bestPassages([chunk('1', 'x')]).map((c) => c.documentId)).toEqual(['x'])
    expect(bestPassages([])).toEqual([])
  })

  it('fuses several queries: pages a list must see first, then passages several queries found', () => {
    const a = [chunk('1', 'x'), chunk('2', 'y')]
    const b = [chunk('2', 'y'), chunk('3', 'z')]
    expect(fuseRankings([a, b], [chunk('9', 'w')]).map((c) => c.chunkId)).toEqual(['9', '2', '1', '3'])
  })
})
