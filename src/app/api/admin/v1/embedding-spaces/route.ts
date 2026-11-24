import { embeddingSpaces } from '@/rag/indexing/service'
import { adminRoute } from '@/rag/http/adminRoute'

/** Registered embedding spaces (provider, model, dimensions, status). */
export const GET = adminRoute('index.spaces', async ({ admin }) => ({ items: await embeddingSpaces(admin) }))
