import { platformOverview } from '@/rag/db/repositories/stats'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'

/** Platform totals: clients and websites by status, documents, chunks, active crawls, recent failures, AI usage and cost estimate this month. */
export const GET = adminRoute('overview', async ({ admin }) => withPlatformTx(admin, (db) => platformOverview(db)))
