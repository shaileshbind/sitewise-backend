import { getModelPrices, modelPricesSchema, setModelPrices } from '@/rag/analytics/service'
import { adminRoute } from '@/rag/http/adminRoute'
import { readJson } from '@/rag/http/route'

/** USD per million tokens per provider and model from a date; the AI_PRICE_* values apply where no row does. */
export const GET = adminRoute('settings.model-prices', async ({ admin }) => getModelPrices(admin))

/** Replaces the whole list; stored daily costs are re-priced from the earliest change. Audited. */
export const PUT = adminRoute('settings.model-prices.update', async ({ req, admin }) => setModelPrices(admin, await readJson(req, modelPricesSchema, 64 * 1024)))
