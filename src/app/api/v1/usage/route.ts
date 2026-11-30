import { getClientUsage, getOwnClient } from '@/rag/db/repositories/clients'
import { currentPeriod, getUsageCounter } from '@/rag/db/repositories/search'
import { getOwnWebsite } from '@/rag/db/repositories/websites'
import { withProjectTx } from '@/rag/db/tx'
import { authenticate } from '@/rag/http/clientApi'
import { ApiError } from '@/rag/http/errors'
import { route } from '@/rag/http/route'

/**
 * GET /api/v1/usage (secret key): this calendar month (UTC) for the key's website and for its client across all its
 * websites, with the quotas that apply. `remaining` is what is left before either quota is reached (null: no limit).
 */

const left = (limit: number | null, used: number) => (limit === null ? null : Math.max(0, limit - used))
const least = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b))

export const GET = route({ name: 'usage', ipLimit: { limit: 60, windowSeconds: 60 } }, async ({ req, requestId, ip }) => {
  const caller = await authenticate(req, { requestId, ip }, ['secret'])
  const period = currentPeriod()
  const { website, owner, site, client } = await withProjectTx(caller.ctx, async (db) => {
    const w = await getOwnWebsite(db)
    const o = await getOwnClient(db)
    if (!w || !o) throw new ApiError('unauthorized', 'A valid secret API key is required.')
    return { website: w, owner: o, site: await getUsageCounter(db), client: await getClientUsage(db, o.clientId, period) }
  })
  return {
    period,
    website: { searches: site.requests, tokens: site.tokens, quota: { searches: website.quotaMonthlyRequests, tokens: website.quotaMonthlyTokens } },
    client: { searches: client.searches, tokens: client.tokens, quota: { searches: owner.limits.monthlySearches, tokens: owner.limits.monthlyTokens }, overQuota: owner.limits.overQuota },
    remaining: {
      searches: least(left(website.quotaMonthlyRequests, site.requests), left(owner.limits.monthlySearches, client.searches)),
      tokens: least(left(website.quotaMonthlyTokens, site.tokens), left(owner.limits.monthlyTokens, client.tokens)),
    },
  }
})
