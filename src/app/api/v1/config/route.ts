import { getOwnWebsite } from '@/rag/db/repositories/websites'
import { siteAnalysisFor } from '@/rag/domain/siteAnalysis'
import { siteProfile } from '@/rag/domain/siteProfile'
import { withProjectTx } from '@/rag/db/tx'
import { authenticate, withCors } from '@/rag/http/clientApi'
import { preflight } from '@/rag/http/cors'
import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit } from '@/rag/http/rateLimit'
import { jsonResponse, route } from '@/rag/http/route'
import { MAX_QUERY_CHARS } from '@/rag/retrieval/search'

/** GET /api/v1/config: the widget's public settings for this website (PLAN_V2 §11). Nothing in it is secret. */

const CONFIG_PER_MINUTE = 300

export const OPTIONS = route({ name: 'config.preflight', ipLimit: { limit: 120, windowSeconds: 60 } }, async ({ req }) => preflight(req))

export const GET = route({ name: 'config', ipLimit: { limit: 120, windowSeconds: 60 }, browser: true }, async ({ req, requestId, ip }) => {
  const caller = await authenticate(req, { requestId, ip }, ['secret', 'publishable', 'token'])
  return withCors(caller, async () => {
    const rl = await consumeRateLimit(`cred:${caller.credentialId}:config`, CONFIG_PER_MINUTE, 60)
    if (!rl.allowed) throw new ApiError('rate_limited', 'Too many requests', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
    const { website, found } = await withProjectTx(caller.ctx, async (db) => {
      const site = await getOwnWebsite(db)
      return { website: site, found: site ? await siteAnalysisFor(db, [new URL(site.websiteUrl).origin]) : undefined }
    })
    if (!website) throw new ApiError('unauthorized', 'A valid API key is required.')
    // The assistant as the site's own pages describe it, unless an administrator set it (domain/siteProfile.ts).
    const profile = siteProfile(website, found)
    return jsonResponse(
      {
        website: { name: website.name },
        widget: { ...website.widgetConfig, suggestedQuestions: profile.starterQuestions },
        assistant: { brandName: profile.brandName, assistantName: profile.assistantName, helpTopics: profile.helpTopics, contactUrl: profile.contactUrl, contactEmail: profile.contactEmail },
        limits: { maxQueryChars: MAX_QUERY_CHARS },
        streaming: true,
      },
      { requestId, headers: caller.cors },
    )
  })
})
