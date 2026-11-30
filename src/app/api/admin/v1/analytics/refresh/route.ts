import { runUsageRollup } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { ApiError } from '@/rag/http/errors'
import { consumeRateLimit } from '@/rag/http/rateLimit'

/** Recomputes today's and yesterday's roll-ups now instead of at the next hourly run (once a minute, platform-wide). */
export const POST = adminRoute('analytics.refresh', async ({ admin }) => {
  const rl = await consumeRateLimit('analytics:refresh', 1, 60)
  if (!rl.allowed) throw new ApiError('rate_limited', 'Analytics were refreshed less than a minute ago', undefined, { 'retry-after': String(rl.retryAfterSeconds) })
  return { rows: await runUsageRollup(admin), refreshedAt: new Date().toISOString() }
})
